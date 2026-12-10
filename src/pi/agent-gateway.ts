import type { TaskChecklistItem } from "./task-checklist.js";
import type { TaskReceiptSummary } from "./task-receipt.js";
import type { SubagentProfile } from "./subagents.js";
import type { InterrogationVerdict } from "./read-only-review.js";

export type AgentEvent =
  | { type: "model_request_started" }
  | { type: "text_delta"; text: string }
  | { type: "message_complete"; text: string; stopReason?: string }
  | {
      type: "tool_started";
      id: string;
      name: string;
      summary: string;
      detail?: string;
      diff?: string;
      addedLines?: number;
      truncated?: boolean;
    }
  | {
      type: "tool_finished";
      id: string;
      status: "ok" | "error";
      error?: string;
      output?: string;
      diff?: string;
      addedLines?: number;
      removedLines?: number;
      firstChangedLine?: number;
      fullOutputPath?: string;
      durationMs?: number;
      truncated?: boolean;
    }
  | {
      type: "usage";
      inputTokens?: number;
      outputTokens?: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
      stopReason?: string;
    }
  | { type: "context_usage"; usage: SessionContextUsage | undefined }
  | {
      type: "compaction";
      phase: "start" | "end";
      reason: "manual" | "threshold" | "overflow";
      tokensBefore?: number;
      estimatedTokensAfter?: number;
      aborted?: boolean;
      willRetry?: boolean;
      error?: string;
    }
  | { type: "todo_updated"; tasks: TaskChecklistItem[] }
  | { type: "subagent_started"; id: string; name: string; task: string }
  | {
      type: "subagent_finished";
      id: string;
      name: string;
      status: "ok" | "error" | "cancelled";
      durationMs: number;
      summary?: string;
      error?: string;
    }
  | { type: "run_settled"; aborted: boolean; telemetry?: RunTelemetry }
  | { type: "task_receipt"; text: string; summary?: TaskReceiptSummary }
  | { type: "interrogation_started"; scopeLabel: string; attempt: number }
  | {
      type: "interrogation_finished";
      scopeLabel: string;
      attempt: number;
      status: "ok" | "empty" | "error" | "cancelled";
      verdict?: InterrogationVerdict;
      report: string;
      autoFixing?: boolean;
    }
  | { type: "memory_supplied"; ids: readonly string[] }
  | { type: "error"; message: string };

export interface ModelInfo {
  provider: string;
  id: string;
  name: string;
  /** Input kinds the model accepts; images are dropped before the request when "image" is absent. */
  input?: ("text" | "image")[];
}

/** A base64-encoded image attached to a new prompt. */
export interface PromptImage {
  data: string;
  mimeType: string;
}

export interface ProviderInfo {
  id: string;
  name: string;
  configured: boolean;
  authMethods: ProviderAuthMethod[];
}

export type ProviderAuthType = "api_key" | "oauth";

export interface ProviderAuthMethod {
  type: ProviderAuthType;
  name: string;
  isSubscription?: boolean;
  loginLabel?: string;
}

export type ProviderAuthPrompt =
  | {
      type: "text" | "secret" | "manual_code";
      message: string;
      placeholder?: string;
      signal?: AbortSignal;
    }
  | {
      type: "select";
      message: string;
      options: { id: string; label: string; description?: string }[];
      signal?: AbortSignal;
    };

export type ProviderAuthEvent =
  | { type: "info"; message: string; links?: { url: string; label?: string }[] }
  | { type: "auth_url"; url: string; instructions?: string }
  | {
      type: "device_code";
      userCode: string;
      verificationUri: string;
      openBrowserOnConfirm?: boolean;
      copyCodeOnConfirm?: boolean;
      intervalSeconds?: number;
      expiresInSeconds?: number;
    }
  | { type: "progress"; message: string };

export interface ProviderAuthInteraction {
  signal: AbortSignal;
  prompt(prompt: ProviderAuthPrompt): Promise<string>;
  notify(event: ProviderAuthEvent): void;
}

export interface ThinkingInfo {
  current: string;
  available: string[];
}

export interface SessionInfo {
  id: string;
  path: string;
  name?: string;
  created: Date;
  modified: Date;
  messageCount: number;
  firstMessage: string;
}

export interface CurrentSessionInfo {
  id: string;
  path?: string;
  name?: string;
}

export interface SessionContextUsage {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

export interface SessionCompactionResult {
  tokensBefore: number;
  estimatedTokensAfter?: number;
}

export interface PermissionDecision {
  toolName: string;
  allowed: boolean;
  reason: string;
  timestamp: Date;
  autoApproved?: boolean;
}

export type ExternalAccessRequest = {
  permissionResources?: { action: string; resource: string }[];
  rememberAllowed?: boolean;
  destructive?: boolean;
} & (
  | {
      toolName: string;
      path: string;
      folderPath: string;
      access: "read" | "write";
    }
  | {
      toolName: "bash";
      path: string;
      folderPath: string;
      access: "execute";
      command: string;
      timeoutSeconds: number;
      sandboxed: boolean;
      reason?: string;
    }
  | {
      toolName: string;
      serverName: string;
      access: "mcp";
      inputSummary: string;
      reason?: string;
    }
  | {
      toolName: string;
      sourceName: string;
      access: "tool";
      inputSummary: string;
      reason: string;
    }
);

export type ExternalAccessChoice = "once" | "session" | "always" | "deny";

export interface ExternalAccessGrant {
  id: string;
  path: string;
  requestedPath: string;
  access: "read" | "write";
}

export interface SessionPermissionGrant {
  id: string;
  type: "shell" | "tool";
  description: string;
  identity: string;
  sourceName: string;
  workspace?: string;
  sandboxed?: boolean;
}

export type PermissionMode = "plan" | "build";

export interface SessionMessage {
  role: "user" | "assistant";
  text: string;
}

export interface ReadOnlyReviewUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export type PromptDisposition = "normal" | "steer" | "follow_up";

export interface AgentResource {
  name: string;
  description: string;
}

export interface ForkPoint {
  entryId: string;
  text: string;
}

export interface SandboxStatus {
  enabled: boolean;
  runtime: "seatbelt" | "bwrap" | null;
  available: boolean;
}

export interface McpCommandNotice {
  level: "info" | "warning" | "error";
  message: string;
}

export interface McpServerStatus {
  name: string;
  state: "connected" | "needs-auth" | "disabled" | "disconnected" | "error";
  toolCount: number | null;
  exposure: string;
  error: string | null;
}

export interface McpStatusReport {
  servers: McpServerStatus[];
  issues: string[];
}

export type McpAction = "login" | "logout" | "reconnect" | "complete";

export interface McpActionOutcome {
  notices: McpCommandNotice[];
  /** Browser step of a sign-in; the caller opens it, then runs the `complete` action. */
  authorizationUrl?: string;
}

/** Host channels MCP sign-in uses: streamed events and redirect-URL prompts. */
export interface McpCommandHost {
  prompt(
    loginId: string,
    prompt: ProviderAuthPrompt,
    signal: AbortSignal,
  ): Promise<string>;
  notify(loginId: string, event: ProviderAuthEvent): void;
}

/** Per-run harness efficiency counters attached to `run_settled`. */
export interface RunTelemetry {
  turns: number;
  toolCalls: number;
  toolErrors: number;
  toolMs: number;
  elapsedMs: number;
}

export interface AgentGateway {
  isRunning(): boolean;
  send(
    prompt: string,
    disposition?: PromptDisposition,
    images?: PromptImage[],
  ): Promise<void>;
  cancel(): Promise<void>;
  listModels(): Promise<ModelInfo[]>;
  currentModel(): ModelInfo | undefined;
  selectModel(model: ModelInfo): Promise<void>;
  listProviders(): ProviderInfo[];
  login(
    providerId: string,
    authType: ProviderAuthType,
    interaction: ProviderAuthInteraction,
  ): Promise<void>;
  logout(providerId: string): Promise<void>;
  getThinkingInfo(): ThinkingInfo;
  setThinkingLevel(level: string): void;
  listSessions(): Promise<SessionInfo[]>;
  currentSession(): CurrentSessionInfo;
  getContextUsage?(): SessionContextUsage | undefined;
  sessionHistory(): SessionMessage[];
  listSkills(): AgentResource[];
  listPromptTemplates(): AgentResource[];
  isResourceCommand(prompt: string): boolean;
  /** Reloads mcp.json, applies workspace trust, and reports every configured server. */
  mcpStatus?(projectTrusted: boolean): Promise<McpStatusReport>;
  mcpAction?(
    action: McpAction,
    name: string,
    projectTrusted: boolean,
  ): Promise<McpActionOutcome>;
  /** Reloads mcp.json after an edit and connects enabled servers in the background. */
  refreshMcpServers?(projectTrusted: boolean): Promise<void>;
  listForkPoints(): ForkPoint[];
  fork(entryId: string): Promise<void>;
  compact(customInstructions?: string): Promise<SessionCompactionResult>;
  newSession(): Promise<void>;
  resumeSession(path: string): Promise<void>;
  setMode(mode: PermissionMode): void;
  setAutoApprove?(enabled: boolean): void;
  getAutoApprove?(): boolean;
  inspectGitChanges(): Promise<string>;
  getExecutionProfile?(): "fast" | "verify";
  setExecutionProfile?(profile: "fast" | "verify"): void;
  getAutoInterrogate?(): { enabled: boolean; autoFix: boolean };
  setAutoInterrogate?(enabled: boolean, autoFix?: boolean): void;
  interrogateChanges?(options?: {
    target?: "working" | "commit" | "branch";
  }): Promise<string>;
  reviewGitChanges(options?: {
    taskContext?: string;
    paths?: string[];
    isolatedEvaluation?: boolean;
    onMetrics?: (metrics: {
      providerRequests: number;
      usage: ReadOnlyReviewUsage | undefined;
      diagnostics?: {
        response: string;
        stopReasons: string[];
        tools: string[];
        errors: string[];
        settled: boolean;
        aborted: boolean;
      };
    }) => void;
  }): Promise<string>;
  getUsageStats?(): ReadOnlyReviewUsage;
  exploreReadOnly(task: string): Promise<string>;
  architectReadOnly(task: string): Promise<string>;
  listSubagents(): SubagentProfile[];
  runSubagent(name: string, task: string): Promise<string>;
  listRepositoryInstructions?(): Promise<string[]>;
  getUndoPreview(): string;
  undoLastFileChange(): Promise<string>;
  getPermissionDecisions(): PermissionDecision[];
  setExternalAccessPrompt(
    handler:
      | ((request: ExternalAccessRequest) => Promise<ExternalAccessChoice>)
      | undefined,
  ): void;
  getExternalAccessGrants(): ExternalAccessGrant[];
  getSessionPermissionGrants(): SessionPermissionGrant[];
  getSavedPermissionGrants?(): Promise<SessionPermissionGrant[]>;
  revokeExternalAccessGrant(id: string): boolean | Promise<boolean>;
  getActiveTools(): string[];
  getSandboxStatus?(): SandboxStatus;
  subscribe(handler: (event: AgentEvent) => void): () => void;
  dispose(): Promise<void>;
}
