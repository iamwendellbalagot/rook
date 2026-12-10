import { randomUUID } from "node:crypto";
import { McpOAuthAuthorizationRequiredError } from "@earendil-works/pi-mcp/oauth";
import { Type } from "typebox";
import type {
  AgentEvent,
  AgentGateway,
  AgentResource,
  CurrentSessionInfo,
  ExternalAccessChoice,
  ExternalAccessGrant,
  ExternalAccessRequest,
  ForkPoint,
  McpAction,
  McpActionOutcome,
  McpCommandHost,
  McpCommandNotice,
  McpStatusReport,
  ModelInfo,
  PromptImage,
  PermissionDecision,
  PermissionMode,
  PromptDisposition,
  ProviderAuthInteraction,
  ProviderAuthType,
  ProviderInfo,
  ReadOnlyReviewUsage,
  SandboxStatus,
  SessionCompactionResult,
  SessionContextUsage,
  SessionInfo,
  SessionMessage,
  SessionPermissionGrant,
  ThinkingInfo,
} from "../pi/agent-gateway.js";
import type { RookModelDescriptor, ThinkingLevel } from "./llm-types.js";
import {
  defineTool,
  type ExtensionAPI,
  type InlineExtension,
  type RookToolDefinition,
} from "./types.js";
import { ExtensionRunner } from "./extension-runner.js";
import { PiAiRuntimeAdapter } from "./pi-ai-adapter.js";
import {
  RookSessionStore,
  compactionKeepBoundary,
  extractMessageText,
} from "./session-store.js";
import { AgentLoop } from "./agent-loop.js";
import { buildBaseSystemPrompt } from "./prompt-builder.js";
import { RookMcpManager } from "./mcp-manager.js";
import { createBuiltinFsTools } from "./tools/fs-tools.js";
import { FileReadTracker } from "./tools/file-state.js";
import { createNativeBashTool } from "./tools/bash-tool.js";
import { expandSkillCommand, type LoadedSkill } from "./skills-loader.js";
import {
  createCircuitBreakerExtension,
  createLoopGuardExtension,
  discoverRookSkills,
  estimateTokens,
  restoredInputTokens,
  generateRookCompactionSummary,
  pickInitialModel,
  shouldCompactAtThreshold,
} from "./gateway-helpers.js";
import {
  TaskState,
  createTaskStateExtension,
  createTaskStateTool,
  TASK_STATE_SESSION_ENTRY,
} from "../pi/task-state.js";
import {
  createTaskChecklistTool,
  restoreTaskChecklistFromEntries,
  TASK_CHECKLIST_SESSION_ENTRY,
  TASK_CHECKLIST_TOOL_NAME,
  type TaskChecklistItem,
} from "../pi/task-checklist.js";
import {
  BackgroundJobs,
  createBackgroundJobTool,
} from "../pi/background-jobs.js";
import { createCompletionGuardExtension } from "../pi/completion-guard.js";
import { TaskReceipt } from "../pi/task-receipt.js";
import { loadProjectRecipes } from "../repo/project-recipes.js";
import { createChangeImpactTool } from "../pi/change-impact.js";
import {
  createExecutionPolicyExtension,
  loadExecutionPolicyConfig,
  PROFILE_MAX_CONTINUATIONS,
  type ExecutionProfile,
} from "../pi/execution-policy.js";
import {
  changedRepoFiles,
  createPlanInspectionTool,
  inspectGitBranchAhead,
  inspectGitCommit,
  inspectGitWorkspace,
  captureReviewBoundary,
  captureChangeReview,
  reviewWorkspaceRoot,
  type ReviewBoundary,
} from "../pi/plan-inspection-tool.js";
import { createWorkspaceSearchTool } from "../pi/workspace-search-tool.js";
import { createWorkspaceMapTool } from "../pi/workspace-map-tool.js";
import { createSessionHistoryTool } from "../pi/session-history-tool.js";
import { createCodeIntelligenceTool } from "../pi/code-intelligence-tool.js";
import {
  createToolPolicyExtension,
  ToolPolicy,
} from "../policy/tool-policy.js";
import { WorkspaceModelConfiguration } from "../pi/workspace-models.js";
import {
  buildAdversarialInterrogationPrompt,
  buildInterrogationFixPrompt,
  buildReadOnlyReviewPrompt,
  formatInterrogationTerminalReport,
  parseInterrogationResponse,
  recentReviewTaskContext,
  runReadOnlyReview,
  shouldAutoFixInterrogation,
  type ReadOnlyReviewDiagnostics,
} from "../pi/read-only-review.js";
import {
  type HostContextData,
  type RetrievedMemoryContext,
  createMemoryContextExtension,
} from "../memory/context.js";
import type { CodebaseIndex } from "../memory/codebase-index.js";
import {
  createRepositoryInstructionsExtension,
  loadRepositoryInstructions,
  type RepositoryInstructions,
} from "../repo/instructions.js";
import type { MemoryCaptureManager } from "../memory/capture.js";
import {
  buildSubagentPrompt,
  formatSubagentToolDescription,
  loadSubagentProfiles,
  type SubagentProfile,
} from "../pi/subagents.js";
import {
  createPlaybookTool,
  loadPlaybooks,
  PLAYBOOK_TOOL_NAME,
} from "../pi/playbooks.js";
import type { ReviewBudget } from "../pi/review-budget.js";
import type { PilotRunGuard } from "../eval/pilot-run-guard.js";

export { createLoopGuardExtension, shouldCompactAtThreshold };

const PLAN_TOOLS = [
  "read",
  "find",
  "ls",
  "rook_inspect",
  "rook_search",
  "rook_map",
  "rook_code",
  "rook_task",
  "rook_history",
  "rook_agent",
  PLAYBOOK_TOOL_NAME,
  TASK_CHECKLIST_TOOL_NAME,
];
/** Build-mode tools; `ls`, `rook_map`, `rook_history`, and `rook_job` are redundant here (see <workspace_orientation>, `find`, and `rook_search`). */
export const BUILD_TOOLS = [
  "read",
  "find",
  "edit",
  "write",
  "bash",
  "rook_inspect",
  "rook_search",
  "rook_code",
  "rook_impact",
  "rook_task",
  "rook_agent",
  PLAYBOOK_TOOL_NAME,
  TASK_CHECKLIST_TOOL_NAME,
];

/** Subagent limits advertised by `rook_agent`'s description. */
const SUBAGENT_MAX_PROVIDER_REQUESTS = 12;
const SUBAGENT_TIMEOUT_MS = 120_000;

const THINKING_LEVELS: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
];

export interface RookAgentGatewayOptions {
  sessionDir?: string;
  memoryContext?: (
    prompt: string,
  ) => RetrievedMemoryContext | Promise<RetrievedMemoryContext>;
  workspaceOrientation?: string;
  codebaseIndex?: CodebaseIndex;
  scopedMemoryFactory?: (
    onSupplied: (ids: readonly string[]) => void,
  ) => InlineExtension;
  hostContext?: HostContextData;
  repositoryInstructions?: (
    prompt: string,
  ) => RepositoryInstructions | Promise<RepositoryInstructions>;
  repositoryInstructionsExtension?: InlineExtension;
  listRepositoryInstructions?: () => string[] | Promise<string[]>;
  memoryCapture?: MemoryCaptureManager;
  readOnlyTools?: string[];
  /** One provider request, no tools, no repository instructions or execution policy (one-off Laplace features). */
  singleShot?: boolean;
  allowedTools?: string[];
  /** False for isolated security review: no MCP servers or MCP tools. */
  mcpAccess?: boolean;
  /** Host channels for MCP sign-in events and redirect prompts. */
  mcpHost?: McpCommandHost;
  /** Trusted workspaces let project-level mcp.json servers start; untrusted ones stay inactive. */
  mcpProjectTrusted?: boolean;
  reviewBudget?: ReviewBudget;
  maxOutputTokensPerResponse?: number;
  maxProviderRequests?: number;
  pilotRunGuard?: PilotRunGuard;
  isolatedEvaluation?: boolean;
  autoApprove?: boolean;
  autoInterrogate?: boolean;
  autoFixInterrogation?: boolean;
  onProviderRequest?: (count: number) => void;
  /** Optional shared adapter for lightweight subagents/reviews. */
  sharedAdapter?: PiAiRuntimeAdapter;
  /** Disable session file persistence (used by ephemeral subagents/reviews). */
  ephemeralSession?: boolean;
  /** Override context-window compaction threshold ratio (default 0.85). */
  compactionThresholdRatio?: number;
}

export async function createRookAgentGateway(
  cwd = process.cwd(),
  options: RookAgentGatewayOptions = {},
): Promise<AgentGateway> {
  const handlers = new Set<(event: AgentEvent) => void>();
  const emit = (event: AgentEvent) => {
    for (const handler of handlers) {
      try {
        handler(event);
      } catch {
        // Isolate subscriber errors.
      }
    }
  };

  // Adapter + models + workspace models.json
  const adapter = options.sharedAdapter ?? new PiAiRuntimeAdapter();
  if (!options.sharedAdapter) {
    await adapter.init();
  }
  const workspaceModels = new WorkspaceModelConfiguration(adapter);
  try {
    await workspaceModels.refresh(cwd);
  } catch {
    // Workspace models.json validation errors are surfaced via capabilities/UI.
  }

  // Session store
  let session: RookSessionStore = options.ephemeralSession
    ? RookSessionStore.inMemory(cwd)
    : RookSessionStore.create(cwd, options.sessionDir);

  // Active model & thinking level
  let activeModel: RookModelDescriptor | undefined =
    await pickInitialModel(adapter);
  let thinkingLevel: ThinkingLevel = "off";
  let mode: PermissionMode = "plan";
  let autoInterrogate = options.autoInterrogate ?? false;
  let autoFixInterrogation = options.autoFixInterrogation ?? false;
  let providerRequests = 0;
  let lastUsage: ReadOnlyReviewUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  let lastInputTokens: number | null = null;
  let activeReceipt: TaskReceipt | undefined;
  let lastBuildBoundary: ReviewBoundary | undefined;
  let checklist: TaskChecklistItem[] = [];
  let cachedSkills: LoadedSkill[] = discoverRookSkills(cwd);
  let lastSuppliedMemoryIds: readonly string[] = [];

  // Policy, recipes, task state, background jobs
  const policyConfig = await loadExecutionPolicyConfig(cwd);
  let executionProfile: ExecutionProfile = policyConfig.profile;
  let verifyBeforeSettle = policyConfig.verifyBeforeSettle;
  const fastModel = policyConfig.fastModel
    ? adapter.getModel(
        policyConfig.fastModel.provider,
        policyConfig.fastModel.id,
      )
    : undefined;
  const recipes = await loadProjectRecipes(cwd);
  const policy = new ToolPolicy(cwd);
  let autoApprove = options.autoApprove ?? false;
  policy.setAutoApprove(autoApprove);
  const taskState = new TaskState();
  await taskState.bind(
    cwd,
    session.getSessionId(),
    session.getBranch(),
    (snap) => {
      session.appendCustomEntry(TASK_STATE_SESSION_ENTRY, snap);
    },
  );
  const backgroundJobs = new BackgroundJobs(cwd);

  // MCP manager
  const mcpManager = new RookMcpManager(cwd, {
    enabled: options.mcpAccess !== false,
    trustProject: options.mcpProjectTrusted === true,
  });
  let mcpStartup: Promise<void> = Promise.resolve();
  if (options.mcpAccess !== false) {
    await mcpManager.reloadConfigs();
    mcpStartup = mcpManager.connectEnabled();
  }

  // Subagent & playbook definitions
  let subagents: SubagentProfile[] = await loadSubagentProfiles(cwd);
  const playbooks = await loadPlaybooks(cwd);

  // Built-in + Rook tools
  const fileTracker = new FileReadTracker();
  const fsTools = createBuiltinFsTools(cwd, { fileTracker });
  const bashTool = createNativeBashTool(cwd);
  const inspectTool = createPlanInspectionTool(cwd);
  const searchTool = createWorkspaceSearchTool(cwd);
  const mapTool = createWorkspaceMapTool(cwd, options.codebaseIndex);
  const codeTool = createCodeIntelligenceTool(cwd);
  const impactTool = createChangeImpactTool(cwd, policyConfig);
  const taskTool = createTaskStateTool(taskState);
  const historyTool = createSessionHistoryTool(() => session);
  const jobTool = createBackgroundJobTool(backgroundJobs);
  const updateChecklist = (items: TaskChecklistItem[]) => {
    checklist = items;
    session.appendCustomEntry(TASK_CHECKLIST_SESSION_ENTRY, items);
    emit({ type: "todo_updated", tasks: items });
  };
  const playbookTool = createPlaybookTool(() => playbooks, updateChecklist);
  const checklistTool = createTaskChecklistTool(updateChecklist);

  const runSubagentInternal = async (
    name: string,
    task: string,
    parentSignal?: AbortSignal,
  ): Promise<string> => {
    const profile = subagents.find((s) => s.name === name);
    if (!profile) {
      throw new Error(`Unknown subagent profile: ${name}`);
    }
    const subId = randomUUID().slice(0, 8);
    const startedAt = Date.now();
    emit({ type: "subagent_started", id: subId, name, task });
    let subGateway: AgentGateway | undefined;
    try {
      subGateway = await createRookAgentGateway(cwd, {
        sharedAdapter: adapter,
        ephemeralSession: true,
        mcpAccess: false,
        readOnlyTools: profile.tools,
        maxProviderRequests: SUBAGENT_MAX_PROVIDER_REQUESTS,
        ...(options.workspaceOrientation
          ? { workspaceOrientation: options.workspaceOrientation }
          : {}),
        ...(options.codebaseIndex
          ? { codebaseIndex: options.codebaseIndex }
          : {}),
      });
      const subModel =
        profile.name === "explorer" && fastModel ? fastModel : activeModel;
      if (subModel) {
        await subGateway.selectModel({
          provider: subModel.provider,
          id: subModel.id,
          name: subModel.name,
        });
      }
      let output = "";
      subGateway.subscribe((event) => {
        if (event.type === "message_complete") {
          output = event.text;
        }
      });
      const stop = AbortSignal.any(
        parentSignal
          ? [parentSignal, AbortSignal.timeout(SUBAGENT_TIMEOUT_MS)]
          : [AbortSignal.timeout(SUBAGENT_TIMEOUT_MS)],
      );
      stop.addEventListener("abort", () => void subGateway?.cancel(), {
        once: true,
      });
      if (stop.aborted)
        throw new Error("Subagent cancelled before it started.");
      await subGateway.send(buildSubagentPrompt(profile, task));
      emit({
        type: "subagent_finished",
        id: subId,
        name,
        status: "ok",
        durationMs: Date.now() - startedAt,
        summary: output.slice(0, 240),
      });
      return output || "(subagent returned no text)";
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      emit({
        type: "subagent_finished",
        id: subId,
        name,
        status: "error",
        durationMs: Date.now() - startedAt,
        error: message,
      });
      throw error;
    } finally {
      await subGateway?.dispose();
    }
  };

  const agentTool = defineTool({
    name: "rook_agent",
    label: "Run read-only subagent",
    description: formatSubagentToolDescription(subagents),
    parameters: Type.Object({
      agent: Type.String({ description: "Subagent profile name." }),
      task: Type.String({
        description: "Focused read-only task for the subagent.",
      }),
    }),
    execute: async (_id, params, signal) => {
      const result = await runSubagentInternal(
        params.agent,
        params.task,
        signal,
      );
      return { content: [{ type: "text", text: result }] };
    },
  });

  const staticTools = new Map<string, RookToolDefinition>(
    [
      ...fsTools,
      bashTool,
      inspectTool,
      searchTool,
      mapTool,
      codeTool,
      impactTool,
      taskTool,
      historyTool,
      jobTool,
      playbookTool,
      checklistTool,
      agentTool,
    ].map((t) => [t.name, t]),
  );

  const getActiveToolNames = (): string[] => {
    if (options.pilotRunGuard) return [...options.pilotRunGuard.allowedTools];
    const mcpNames =
      options.mcpAccess !== false ? mcpManager.getToolNames() : [];
    if (options.readOnlyTools) {
      return [
        ...options.readOnlyTools.filter((n) => PLAN_TOOLS.includes(n)),
        ...mcpNames,
      ];
    }
    const modeTools = mode === "build" ? BUILD_TOOLS : PLAN_TOOLS;
    if (options.allowedTools) {
      return [
        ...options.allowedTools.filter((n) => modeTools.includes(n)),
        ...mcpNames,
      ];
    }
    return [...modeTools, ...mcpNames];
  };

  const getActiveToolDefinitions = (): RookToolDefinition[] => {
    const mcpMap = new Map(mcpManager.getTools().map((t) => [t.name, t]));
    const defs: RookToolDefinition[] = [];
    for (const name of getActiveToolNames()) {
      const def = staticTools.get(name) ?? mcpMap.get(name);
      if (def) defs.push(def);
    }
    return defs;
  };

  // Register Rook extensions on ExtensionRunner
  const extensions = new ExtensionRunner();
  extensions.register(createToolPolicyExtension(policy, () => activeReceipt));
  if (!options.singleShot) {
    extensions.register(
      createExecutionPolicyExtension(() => mode, policyConfig, {
        projectRecipes: recipes,
        playbooks,
      }),
    );
  }

  if (!options.singleShot) {
    if (options.repositoryInstructionsExtension) {
      extensions.register(options.repositoryInstructionsExtension);
    } else {
      const composeInstructions =
        options.repositoryInstructions ??
        ((prompt: string) => loadRepositoryInstructions(cwd, prompt));
      extensions.register(
        createRepositoryInstructionsExtension(composeInstructions),
      );
    }
  }

  if (options.memoryContext) {
    extensions.register(
      createMemoryContextExtension(options.memoryContext, (ids) => {
        lastSuppliedMemoryIds = ids;
        emit({ type: "memory_supplied", ids });
      }),
    );
  }

  if (options.memoryCapture) {
    extensions.register(options.memoryCapture.createExtension());
  }

  if (options.scopedMemoryFactory && !options.isolatedEvaluation) {
    extensions.register(
      options.scopedMemoryFactory((ids) => {
        lastSuppliedMemoryIds = ids;
        emit({ type: "memory_supplied", ids });
      }),
    );
  }

  extensions.register(createTaskStateExtension(taskState));
  extensions.register(
    createCompletionGuardExtension({
      getMode: () => mode,
      getChecklist: () => checklist,
      getTask: () => taskState.snapshot(),
      getReceipt: () => activeReceipt,
      getVerifyBeforeSettle: () => verifyBeforeSettle,
      getMaxContinuations: () => PROFILE_MAX_CONTINUATIONS[executionProfile],
      getRecipeHints: () => recipes,
      onIncomplete: (notice) => {
        emit({ type: "error", message: notice });
      },
    }),
  );
  extensions.register(createLoopGuardExtension());
  extensions.register(createCircuitBreakerExtension(cwd));

  if (options.reviewBudget) {
    extensions.register(options.reviewBudget.extension());
  }

  // Max provider request budget guard (for evals / bounded reviews)
  const providerRequestCap =
    options.maxProviderRequests ?? (options.singleShot ? 1 : undefined);
  if (providerRequestCap !== undefined) {
    const cap = providerRequestCap;
    extensions.register((api) => {
      api.on("context", () => {
        if (providerRequests >= cap) {
          throw new Error(
            `Provider request limit (${cap}) reached for this run.`,
          );
        }
      });
    });
  }

  // Rook-aware compaction helper
  const compactSession = async (
    customInstructions?: string,
    reason: "manual" | "threshold" | "overflow" = "manual",
  ): Promise<SessionCompactionResult> => {
    const ctx = {
      cwd,
      sessionId: session.getSessionId(),
      sessionManager: { getSessionId: () => session.getSessionId() },
      ui: { setStatus: () => {} },
    };
    await extensions.emitSessionLifecycle("session_before_compact", ctx);
    const messages = session.buildContextMessages();
    const tokensBefore = estimateTokens(messages);

    emit({
      type: "compaction",
      phase: "start",
      reason,
      tokensBefore,
    });

    try {
      const summary = await generateRookCompactionSummary({
        adapter,
        model: fastModel ?? activeModel,
        messages,
        task: taskState.snapshot(),
        checklist,
        memoryIds: lastSuppliedMemoryIds,
        ...(activeReceipt ? { receipt: activeReceipt.summary() } : {}),
        ...(customInstructions !== undefined ? { customInstructions } : {}),
      });

      // Keep roughly the most recent entries verbatim, starting on a safe boundary.
      const firstKept = compactionKeepBoundary(session.getBranch());

      // Compacted reads are no longer in context, so they cannot be treated as repeats.
      fileTracker.forgetReadWindows();
      session.appendCompaction(summary, {
        ...(firstKept ? { firstKeptEntryId: firstKept } : {}),
        tokensBefore,
        details: {
          preservedTaskStatus: taskState.snapshot().status,
          preservedChecklistCount: checklist.length,
          preservedMemoryIds: [...lastSuppliedMemoryIds],
        },
      });

      const estimatedTokensAfter = estimateTokens(
        session.buildContextMessages(),
      );
      lastInputTokens = estimatedTokensAfter;
      if (activeModel) {
        const percent =
          activeModel.contextWindow > 0
            ? Math.min(
                100,
                Math.round(
                  (estimatedTokensAfter / activeModel.contextWindow) * 100,
                ),
              )
            : null;
        emit({
          type: "context_usage",
          usage: {
            tokens: estimatedTokensAfter,
            contextWindow: activeModel.contextWindow,
            percent,
          },
        });
      }
      await extensions.emitSessionLifecycle("session_compact", ctx);
      emit({
        type: "compaction",
        phase: "end",
        reason,
        tokensBefore,
        estimatedTokensAfter,
      });
      return { tokensBefore, estimatedTokensAfter };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      emit({
        type: "compaction",
        phase: "end",
        reason,
        tokensBefore,
        error: message,
      });
      throw error;
    }
  };

  /** Threshold compaction may recur once this many provider requests have passed since the last one. */
  const THRESHOLD_COMPACTION_COOLDOWN_REQUESTS = 10;
  let lastThresholdCompactionAt: number | undefined;

  // Agent loop
  const loop = new AgentLoop({
    cwd,
    adapter,
    extensions,
    getSession: () => session,
    getModel: () => activeModel,
    getThinkingLevel: () => thinkingLevel,
    getMaxOutputTokens: () => options.maxOutputTokensPerResponse,
    getBaseSystemPrompt: () =>
      buildBaseSystemPrompt({
        cwd,
        skills: cachedSkills,
        ...(options.workspaceOrientation && !options.isolatedEvaluation
          ? { workspaceOrientation: options.workspaceOrientation }
          : {}),
      }),
    getActiveTools: () => getActiveToolDefinitions(),
    getSkills: () => cachedSkills,
    onEvent: (event) => {
      if (event.type === "model_request_started") {
        providerRequests++;
        options.onProviderRequest?.(providerRequests);
      } else if (event.type === "usage") {
        const input = event.inputTokens ?? 0;
        const output = event.outputTokens ?? 0;
        const cacheRead = event.cacheReadTokens ?? 0;
        const cacheWrite = event.cacheWriteTokens ?? 0;
        lastInputTokens = input;
        lastUsage = {
          ...lastUsage,
          inputTokens: lastUsage.inputTokens + input,
          outputTokens: lastUsage.outputTokens + output,
          cacheReadTokens: lastUsage.cacheReadTokens + cacheRead,
          cacheWriteTokens: lastUsage.cacheWriteTokens + cacheWrite,
        };
        if (activeModel) {
          const percent =
            activeModel.contextWindow > 0
              ? Math.min(
                  100,
                  Math.round((input / activeModel.contextWindow) * 100),
                )
              : null;
          emit({
            type: "context_usage",
            usage: {
              tokens: input,
              contextWindow: activeModel.contextWindow,
              percent,
            },
          });
        }
      }
      emit(event);
    },
    onContextOverflow: async () => {
      try {
        await compactSession(undefined, "overflow");
        return true;
      } catch {
        return false;
      }
    },
    shouldCompactBeforeTurn: async () => {
      if (
        lastThresholdCompactionAt !== undefined &&
        providerRequests - lastThresholdCompactionAt <
          THRESHOLD_COMPACTION_COOLDOWN_REQUESTS
      ) {
        return false;
      }
      if (
        !shouldCompactAtThreshold(
          lastInputTokens,
          activeModel?.contextWindow,
          options.compactionThresholdRatio,
        )
      ) {
        return false;
      }
      lastThresholdCompactionAt = providerRequests;
      try {
        await compactSession(undefined, "threshold");
        return true;
      } catch {
        return false;
      }
    },
  });

  const makeExtCtx = () => ({
    cwd,
    sessionId: session.getSessionId(),
    sessionManager: { getSessionId: () => session.getSessionId() },
    ui: { setStatus: () => {} },
  });

  await extensions.emitSessionLifecycle("session_start", makeExtCtx());

  const restoreFromSession = async () => {
    const branch = session.getBranch();
    checklist = restoreTaskChecklistFromEntries(branch);
    await taskState.bind(cwd, session.getSessionId(), branch, (snap) => {
      session.appendCustomEntry(TASK_STATE_SESSION_ENTRY, snap);
    });
    const savedModel = session.getLastModel();
    if (savedModel) {
      const found = adapter.getModel(savedModel.provider, savedModel.modelId);
      if (found) activeModel = found;
    }
    lastInputTokens = restoredInputTokens(session);
    const savedThinking = session.getLastThinkingLevel();
    if (
      savedThinking &&
      THINKING_LEVELS.includes(savedThinking as ThinkingLevel)
    ) {
      thinkingLevel = savedThinking as ThinkingLevel;
    }
  };

  const runIsolatedPrompt = async (
    promptText: string,
    readOnlyTools: string[],
  ): Promise<{
    text: string;
    usage: ReadOnlyReviewUsage;
    providerRequests: number;
    diagnostics: ReadOnlyReviewDiagnostics;
  }> => {
    let subProviderRequests = 0;
    const toolsUsed: string[] = [];
    const errors: string[] = [];
    const stopReasons: string[] = [];
    let responseText = "";
    let settled = false;
    let aborted = false;

    const sub = await createRookAgentGateway(cwd, {
      sharedAdapter: adapter,
      ephemeralSession: true,
      mcpAccess: false,
      readOnlyTools,
      onProviderRequest: (count) => {
        subProviderRequests = count;
      },
    });
    try {
      if (activeModel) {
        await sub.selectModel({
          provider: activeModel.provider,
          id: activeModel.id,
          name: activeModel.name,
        });
      }
      sub.subscribe((ev) => {
        if (ev.type === "message_complete") {
          responseText = ev.text;
          if (ev.stopReason) stopReasons.push(ev.stopReason);
        } else if (ev.type === "tool_started") {
          toolsUsed.push(ev.name);
        } else if (ev.type === "error") {
          errors.push(ev.message);
        } else if (ev.type === "run_settled") {
          settled = true;
          aborted = ev.aborted;
        }
      });
      await sub.send(promptText);
      const usage = sub.getUsageStats?.() ?? {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      };
      return {
        text: responseText,
        usage,
        providerRequests: subProviderRequests,
        diagnostics: {
          response: responseText,
          stopReasons,
          tools: toolsUsed,
          errors,
          settled,
          aborted,
        },
      };
    } finally {
      await sub.dispose();
    }
  };

  const gateway: AgentGateway = {
    isRunning: () => loop.isRunning(),

    async send(
      prompt: string,
      disposition: PromptDisposition = "normal",
      images: PromptImage[] = [],
    ) {
      cachedSkills = discoverRookSkills(cwd);
      const expandedPrompt = expandSkillCommand(prompt, cachedSkills).expanded;

      if (images.length > 0) {
        if (loop.isRunning() || disposition !== "normal") {
          throw new Error(
            "Images can only be sent with a new prompt, not as a steer or follow-up.",
          );
        }
        if (!activeModel?.input?.includes("image")) {
          throw new Error(
            `${activeModel?.name ?? "The selected model"} can't read images. Choose a model with image input.`,
          );
        }
      }

      if (loop.isRunning()) {
        if (disposition === "steer") {
          loop.steer(expandedPrompt);
          return;
        }
        if (disposition === "follow_up") {
          loop.followUp(expandedPrompt);
          return;
        }
        throw new Error("A run is already active; use steer or follow_up.");
      }

      await mcpStartup;

      if (mode === "build") {
        activeReceipt = new TaskReceipt(
          cwd,
          recipes.map((recipe) => recipe.command),
        );
        try {
          lastBuildBoundary = await captureReviewBoundary(cwd);
        } catch {
          lastBuildBoundary = undefined;
        }
      } else {
        activeReceipt = undefined;
      }

      const { aborted } = await loop.runPrompt(
        expandedPrompt,
        "user",
        images.map((image) => ({
          type: "image" as const,
          data: image.data,
          mimeType: image.mimeType,
        })),
      );

      if (mode === "build" && activeReceipt && !aborted) {
        const text = activeReceipt.render();
        const summary = activeReceipt.summary();
        if (text) {
          emit({
            type: "task_receipt",
            text,
            summary,
          });
        }
        if (autoInterrogate) {
          try {
            await gateway.interrogateChanges?.({ target: "working" });
          } catch {
            // Interrogation is best-effort after build.
          }
        }
      }
      activeReceipt = undefined;
    },

    async cancel() {
      loop.abort();
    },

    async listModels(): Promise<ModelInfo[]> {
      await workspaceModels.refresh(cwd).catch(() => {});
      const available = await adapter.getAvailableModels();
      const source = available.length > 0 ? available : adapter.getModels();
      return source.map((m) => ({
        provider: m.provider,
        id: m.id,
        name: m.name,
        input: m.input,
      }));
    },

    currentModel(): ModelInfo | undefined {
      if (!activeModel) return undefined;
      return {
        provider: activeModel.provider,
        id: activeModel.id,
        name: activeModel.name,
        input: activeModel.input,
      };
    },

    async selectModel(model: ModelInfo): Promise<void> {
      const found = adapter.getModel(model.provider, model.id);
      if (!found) {
        throw new Error(`Model not found: ${model.provider}/${model.id}`);
      }
      activeModel = found;
      session.appendModelChange(found.provider, found.id);
    },

    listProviders(): ProviderInfo[] {
      return adapter.getProviders();
    },

    async login(
      providerId: string,
      authType: ProviderAuthType,
      interaction: ProviderAuthInteraction,
    ): Promise<void> {
      await adapter.login(
        providerId,
        authType,
        interaction,
        interaction.signal,
      );
      if (!activeModel) {
        activeModel = await pickInitialModel(adapter);
      }
    },

    async logout(providerId: string): Promise<void> {
      await adapter.logout(providerId);
    },

    getThinkingInfo(): ThinkingInfo {
      return {
        current: thinkingLevel,
        available: activeModel?.reasoning ? [...THINKING_LEVELS] : ["off"],
      };
    },

    setThinkingLevel(level: string): void {
      if (!THINKING_LEVELS.includes(level as ThinkingLevel)) {
        throw new Error(`Unsupported thinking level: ${level}`);
      }
      thinkingLevel = level as ThinkingLevel;
      session.appendThinkingLevelChange(thinkingLevel);
    },

    async listSessions(): Promise<SessionInfo[]> {
      return RookSessionStore.listSessions(cwd, options.sessionDir);
    },

    currentSession(): CurrentSessionInfo {
      const path = session.getSessionFile();
      return {
        id: session.getSessionId(),
        ...(path ? { path } : {}),
      };
    },

    getContextUsage(): SessionContextUsage | undefined {
      if (!activeModel) return undefined;
      const percent =
        lastInputTokens !== null && activeModel.contextWindow > 0
          ? Math.min(
              100,
              Math.round((lastInputTokens / activeModel.contextWindow) * 100),
            )
          : null;
      return {
        tokens: lastInputTokens,
        contextWindow: activeModel.contextWindow,
        percent,
      };
    },

    sessionHistory(): SessionMessage[] {
      return session.getVisibleMessages();
    },

    listSkills(): AgentResource[] {
      cachedSkills = discoverRookSkills(cwd);
      return cachedSkills.map((s) => ({
        name: s.name,
        description: s.description,
      }));
    },

    listPromptTemplates(): AgentResource[] {
      return [];
    },

    isResourceCommand(prompt: string): boolean {
      const trimmed = prompt.trim();
      if (!trimmed.startsWith("/")) return false;
      const rawCmd = trimmed.slice(1).split(/\s+/)[0] ?? "";
      const cmd = rawCmd.startsWith("skill:")
        ? rawCmd.slice("skill:".length)
        : rawCmd;
      return cachedSkills.some((s) => s.name === cmd);
    },

    async mcpStatus(projectTrusted: boolean): Promise<McpStatusReport> {
      await mcpManager.setProjectTrusted(projectTrusted);
      await mcpManager.reloadConfigs();
      return { servers: mcpManager.statuses(), issues: [] };
    },

    async mcpAction(
      action: McpAction,
      name: string,
      projectTrusted: boolean,
    ): Promise<McpActionOutcome> {
      try {
        await mcpManager.setProjectTrusted(projectTrusted);
        switch (action) {
          case "login": {
            const authorizationUrl = await mcpManager.login(name);
            if (authorizationUrl) {
              return {
                notices: [
                  {
                    level: "info",
                    message: `Finish signing in to '${name}' in your browser.`,
                  },
                ],
                authorizationUrl,
              };
            }
            return {
              notices: [
                { level: "info", message: `Connected MCP server '${name}'.` },
              ],
            };
          }
          case "complete":
            await mcpManager.completeSignIn(name);
            return {
              notices: [{ level: "info", message: `Signed in to '${name}'.` }],
            };
          case "reconnect":
            await mcpManager.disconnectServer(name);
            await mcpManager.connectServer(name);
            return {
              notices: [
                { level: "info", message: `Reconnected MCP server '${name}'.` },
              ],
            };
          case "logout":
            await mcpManager.signOut(name);
            return {
              notices: [{ level: "info", message: `Signed out of '${name}'.` }],
            };
        }
      } catch (error) {
        return {
          notices: [
            {
              level: "error",
              message:
                error instanceof McpOAuthAuthorizationRequiredError
                  ? `Sign in to '${name}' first.`
                  : error instanceof Error
                    ? error.message
                    : String(error),
            },
          ],
        };
      }
    },

    async refreshMcpServers(projectTrusted: boolean): Promise<void> {
      await mcpManager.setProjectTrusted(projectTrusted);
      await mcpManager.reloadConfigs();
      void mcpManager.connectEnabled();
    },

    listForkPoints(): ForkPoint[] {
      return session.getForkPoints();
    },

    async fork(entryId: string): Promise<void> {
      await extensions.emitSessionLifecycle(
        "session_before_fork",
        makeExtCtx(),
      );
      session.forkBefore(entryId);
      await restoreFromSession();
    },

    async compact(
      customInstructions?: string,
    ): Promise<SessionCompactionResult> {
      return compactSession(customInstructions, "manual");
    },

    async newSession(): Promise<void> {
      await extensions.emitSessionLifecycle(
        "session_before_switch",
        makeExtCtx(),
      );
      adapter.releaseSession?.(session.getSessionId());
      session = options.ephemeralSession
        ? RookSessionStore.inMemory(cwd)
        : RookSessionStore.create(cwd, options.sessionDir);
      fileTracker.clear();
      checklist = [];
      await taskState.bind(cwd, session.getSessionId(), [], (snap) => {
        session.appendCustomEntry(TASK_STATE_SESSION_ENTRY, snap);
      });
      lastInputTokens = null;
      await extensions.emitSessionLifecycle("session_start", makeExtCtx());
    },

    async resumeSession(path: string): Promise<void> {
      await extensions.emitSessionLifecycle(
        "session_before_switch",
        makeExtCtx(),
      );
      adapter.releaseSession?.(session.getSessionId());
      session = RookSessionStore.open(path, cwd);
      fileTracker.clear();
      await restoreFromSession();
      await extensions.emitSessionLifecycle("session_start", makeExtCtx());
    },

    setMode(nextMode: PermissionMode): void {
      mode = nextMode;
      policy.setMode(nextMode);
    },

    setAutoApprove(enabled: boolean): void {
      autoApprove = enabled;
      policy.setAutoApprove(enabled);
    },

    getAutoApprove(): boolean {
      return autoApprove;
    },

    async inspectGitChanges(): Promise<string> {
      const root = reviewWorkspaceRoot(cwd);
      return inspectGitWorkspace(root);
    },

    getExecutionProfile(): ExecutionProfile {
      return executionProfile;
    },

    setExecutionProfile(profile: ExecutionProfile): void {
      executionProfile = profile;
      verifyBeforeSettle = profile === "verify";
    },

    getAutoInterrogate() {
      return { enabled: autoInterrogate, autoFix: autoFixInterrogation };
    },

    setAutoInterrogate(enabled: boolean, autoFix?: boolean) {
      autoInterrogate = enabled;
      if (autoFix !== undefined) autoFixInterrogation = autoFix;
    },

    async interrogateChanges(interrogateOptions = {}): Promise<string> {
      const target = interrogateOptions.target ?? "working";
      const root = reviewWorkspaceRoot(cwd);
      const scopeLabel =
        target === "commit"
          ? "latest commit"
          : target === "branch"
            ? "branch diff"
            : "working changes";
      emit({ type: "interrogation_started", scopeLabel, attempt: 1 });

      try {
        const diffText =
          target === "commit"
            ? (inspectGitCommit(root)?.changes ?? "")
            : target === "branch"
              ? (inspectGitBranchAhead(root)?.changes ?? "")
              : inspectGitWorkspace(root);

        const promptText = buildAdversarialInterrogationPrompt({
          scopeLabel,
          changes: diffText,
          taskContext: recentReviewTaskContext(session.getVisibleMessages()),
        });
        const result = await runIsolatedPrompt(promptText, [
          "read",
          "rook_search",
          "rook_inspect",
        ]);
        const parsed = parseInterrogationResponse(
          result.text,
          scopeLabel,
          activeModel?.name,
        );
        const formatted = formatInterrogationTerminalReport(parsed, 0);
        const willFix =
          mode === "build" &&
          shouldAutoFixInterrogation(parsed, 0, autoFixInterrogation);

        emit({
          type: "interrogation_finished",
          scopeLabel,
          attempt: 1,
          status: result.text ? "ok" : "empty",
          verdict: parsed.verdict,
          report: formatted,
          autoFixing: willFix,
        });

        if (willFix) {
          await loop.runPrompt(buildInterrogationFixPrompt(parsed), "custom");
        }
        return formatted;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        emit({
          type: "interrogation_finished",
          scopeLabel,
          attempt: 1,
          status: "error",
          report: msg,
        });
        throw error;
      }
    },

    async reviewGitChanges(reviewOptions = {}): Promise<string> {
      const root = reviewWorkspaceRoot(cwd);
      const taskContext =
        reviewOptions.taskContext ??
        recentReviewTaskContext(session.getVisibleMessages());
      const changeReq = captureChangeReview(
        root,
        taskContext,
        lastBuildBoundary,
        reviewOptions.paths,
      );
      const diffText = changeReq
        ? changeReq.changes
        : inspectGitWorkspace(root);
      const files = reviewOptions.paths ?? changedRepoFiles(root);
      const promptText = buildReadOnlyReviewPrompt(
        diffText,
        taskContext,
        files,
      );
      const result = await runIsolatedPrompt(promptText, [
        "read",
        "rook_search",
        "rook_inspect",
      ]);
      reviewOptions.onMetrics?.({
        providerRequests: result.providerRequests,
        usage: result.usage,
        diagnostics: result.diagnostics,
      });
      return result.text;
    },

    getUsageStats(): ReadOnlyReviewUsage {
      return { ...lastUsage };
    },

    async exploreReadOnly(task: string): Promise<string> {
      const result = await runIsolatedPrompt(
        `Explore the repository in read-only mode to answer:\n\n${task}`,
        [
          "read",
          "find",
          "ls",
          "rook_search",
          "rook_map",
          "rook_code",
          "rook_inspect",
        ],
      );
      return result.text;
    },

    async architectReadOnly(task: string): Promise<string> {
      const result = await runIsolatedPrompt(
        `Produce a concrete, read-only architectural and implementation proposal (do not edit files) for:\n\n${task}`,
        [
          "read",
          "find",
          "ls",
          "rook_search",
          "rook_map",
          "rook_code",
          "rook_inspect",
        ],
      );
      return result.text;
    },

    listSubagents(): SubagentProfile[] {
      return [...subagents];
    },

    async runSubagent(name: string, task: string): Promise<string> {
      subagents = await loadSubagentProfiles(cwd);
      return runSubagentInternal(name, task);
    },

    async listRepositoryInstructions(): Promise<string[]> {
      if (options.listRepositoryInstructions) {
        return options.listRepositoryInstructions();
      }
      const loaded = await loadRepositoryInstructions(cwd, "");
      return loaded.files;
    },

    getUndoPreview(): string {
      return policy.getUndoPreview();
    },

    async undoLastFileChange(): Promise<string> {
      return policy.undoLastFileChange();
    },

    getPermissionDecisions(): PermissionDecision[] {
      return policy.getDecisions();
    },

    setExternalAccessPrompt(
      handler:
        | ((request: ExternalAccessRequest) => Promise<ExternalAccessChoice>)
        | undefined,
    ): void {
      policy.setExternalAccessPrompt(handler);
    },

    getExternalAccessGrants(): ExternalAccessGrant[] {
      return policy.getExternalAccessGrants();
    },

    getSessionPermissionGrants(): SessionPermissionGrant[] {
      return policy.getSessionPermissionGrants();
    },

    async getSavedPermissionGrants(): Promise<SessionPermissionGrant[]> {
      return policy.getSavedPermissionGrants();
    },

    revokeExternalAccessGrant(id: string): boolean | Promise<boolean> {
      return policy.revokeExternalAccessGrant(id);
    },

    getActiveTools(): string[] {
      return getActiveToolNames();
    },

    getSandboxStatus(): SandboxStatus {
      return { enabled: false, runtime: null, available: false };
    },

    subscribe(handler: (event: AgentEvent) => void): () => void {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },

    async dispose(): Promise<void> {
      loop.abort();
      backgroundJobs.clear();
      await taskState.flush().catch(() => undefined);
      await mcpManager.disconnectAll();
      adapter.releaseSession?.(session.getSessionId());
      handlers.clear();
    },
  };

  return gateway;
}
