import type {
  AssistantMessage,
  CacheRetention,
  ImagePart,
  LlmToolSpec,
  RookLlmProviderAdapter,
  RookMessage,
  RookModelDescriptor,
  ThinkingLevel,
  ToolCallPart,
  ToolResultContentPart,
  UserContentPart,
} from "./llm-types.js";
import type {
  ExtensionContext,
  RookToolDefinition,
  RookToolResult,
  ToolResultEvent,
} from "./types.js";
import type { ExtensionRunner } from "./extension-runner.js";
import type { RookSessionStore } from "./session-store.js";
import { validateToolArguments } from "./tool-validation.js";
import { resolve } from "node:path";
import { ToolOutputPruner } from "./tool-output-pruner.js";
import type { AgentEvent, RunTelemetry } from "../pi/agent-gateway.js";
import { TASK_CHECKLIST_TOOL_NAME } from "../pi/task-checklist.js";
import { formatAgentError } from "../pi/errors.js";
import {
  bounded,
  countDiffLines,
  OUTPUT_VISIBLE_TOOLS,
  oneLine,
  redactedArgsJson,
  resultText,
  stringArg,
} from "../pi/tool-detail.js";

const MAX_RETRIES = 2;
const BASE_RETRY_DELAY_MS = 1_200;
const MAX_TURNS_PER_RUN = 100;
const MAX_PARALLEL_READ_TOOLS = 6;

/**
 * Prompt-cache retention for provider requests: "short" by default, overridable with
 * ROOK_CACHE_RETENTION=none|short|long. `long` trades a higher cache-write price for
 * hits after multi-minute pauses between Dock turns.
 */
const PROMPT_CACHE_RETENTION: CacheRetention =
  parseCacheRetention(process.env.ROOK_CACHE_RETENTION) ?? "short";

function parseCacheRetention(
  value: string | undefined,
): CacheRetention | undefined {
  return value === "none" || value === "short" || value === "long"
    ? value
    : undefined;
}

const CONCURRENT_SAFE_TOOLS = new Set([
  "read",
  "find",
  "ls",
  "rook_search",
  "rook_map",
  "rook_inspect",
  "rook_code",
  "rook_history",
  "rook_agent",
]);
const EDIT_TOOLS = new Set(["edit", "write"]);
const MAX_PARALLEL_SUBAGENTS = 3;

export interface AgentLoopConfig {
  cwd: string;
  adapter: RookLlmProviderAdapter;
  extensions: ExtensionRunner;
  getSession: () => RookSessionStore;
  getModel: () => RookModelDescriptor | undefined;
  getThinkingLevel: () => ThinkingLevel;
  getMaxOutputTokens?: () => number | undefined;
  getBaseSystemPrompt: () => string;
  getActiveTools: () => readonly RookToolDefinition[];
  getSkills?: () => readonly { name: string }[];
  onEvent: (event: AgentEvent) => void;
  onContextOverflow?: () => Promise<boolean>;
  shouldCompactBeforeTurn?: () => Promise<boolean> | boolean;
}

/**
 * Rook-native multi-turn agent loop built directly on `RookLlmProviderAdapter`.
 *
 * Replaces `@earendil-works/pi-coding-agent`'s `AgentSession` + `adaptPiEvent`
 * with direct event emission, deterministic middleware execution, steer/follow-up
 * queueing, completion-guard continuation, and overflow recovery.
 */
export class AgentLoop {
  private activeAbort: AbortController | undefined;
  private running = false;
  private runTelemetry: Omit<RunTelemetry, "elapsedMs"> = {
    turns: 0,
    toolCalls: 0,
    toolErrors: 0,
    toolMs: 0,
  };
  private readonly steeringQueue: string[] = [];
  private readonly followUpQueue: string[] = [];
  private readonly toolOutputPruner = new ToolOutputPruner();

  constructor(private readonly config: AgentLoopConfig) {}

  isRunning(): boolean {
    return this.running;
  }

  steer(text: string): void {
    this.steeringQueue.push(text);
  }

  followUp(text: string): void {
    this.followUpQueue.push(text);
  }

  abort(): void {
    this.activeAbort?.abort();
  }

  async runPrompt(
    prompt: string,
    messageType: "user" | "steer" | "followUp" | "custom" = "user",
    images: readonly ImagePart[] = [],
  ): Promise<{ aborted: boolean }> {
    if (this.running) {
      throw new Error("An agent run is already in progress.");
    }

    this.running = true;
    this.activeAbort = new AbortController();
    const signal = this.activeAbort.signal;
    const startedAt = Date.now();
    this.runTelemetry = { turns: 0, toolCalls: 0, toolErrors: 0, toolMs: 0 };
    let aborted = false;
    let outcome: "completed" | "aborted" | "error" = "completed";

    try {
      await this.executePromptCycle(prompt, messageType, signal, images);

      // Drain queued follow-up prompts while not aborted.
      while (!signal.aborted && this.followUpQueue.length > 0) {
        const nextPrompt = this.followUpQueue.shift()!;
        await this.executePromptCycle(nextPrompt, "followUp", signal);
      }

      if (signal.aborted) {
        aborted = true;
        outcome = "aborted";
      }
    } catch (error) {
      if (signal.aborted) {
        aborted = true;
        outcome = "aborted";
      } else {
        outcome = "error";
        this.config.onEvent({
          type: "error",
          message: formatAgentError(error),
        });
      }
    } finally {
      const ctx = this.extensionContext();
      try {
        await this.config.extensions.emitAgentSettled(
          { type: "agent_settled", aborted, outcome },
          ctx,
        );
      } catch {
        // Never prevent settlement notification.
      }
      this.running = false;
      this.activeAbort = undefined;
      this.config.onEvent({
        type: "run_settled",
        aborted,
        telemetry: { ...this.runTelemetry, elapsedMs: Date.now() - startedAt },
      });
    }

    return { aborted };
  }

  private async executePromptCycle(
    prompt: string,
    messageType: "user" | "steer" | "followUp" | "custom",
    signal: AbortSignal,
    images: readonly ImagePart[] = [],
  ): Promise<void> {
    const session = this.config.getSession();
    const ctx = this.extensionContext();

    const skills = this.config.getSkills?.();
    const beforeStart = await this.config.extensions.emitBeforeAgentStart(
      {
        type: "before_agent_start",
        prompt,
        systemPrompt: this.config.getBaseSystemPrompt(),
        messageType,
        ...(skills ? { systemPromptOptions: { skills } } : {}),
      },
      ctx,
    );

    let systemPrompt = beforeStart.systemPrompt;
    const userContent: string | UserContentPart[] =
      images.length > 0 ? [{ type: "text", text: prompt }, ...images] : prompt;
    session.appendMessage({
      role: "user",
      content: userContent,
      timestamp: Date.now(),
    });
    for (const injected of beforeStart.messages) {
      session.appendCustomMessage(injected.customType, injected.content, {
        ...(injected.display !== undefined
          ? { display: injected.display }
          : {}),
        ...(injected.details !== undefined
          ? { details: injected.details }
          : {}),
      });
    }

    let turnIndex = 0;
    let overflowRetried = false;

    while (!signal.aborted && turnIndex < MAX_TURNS_PER_RUN) {
      // Inject any queued steering messages before starting the next LLM turn.
      while (this.steeringQueue.length > 0) {
        const steerText = this.steeringQueue.shift()!;
        session.appendMessage({
          role: "user",
          content: steerText,
          timestamp: Date.now(),
        });
      }

      const model = this.config.getModel();
      if (!model) {
        throw new Error(
          "No active model configured. Select a model or configure a provider first.",
        );
      }

      const activeTools = this.config.getActiveTools();
      const toolMap = new Map<string, RookToolDefinition>(
        activeTools.map((t) => [t.name, t]),
      );
      const toolSpecs: LlmToolSpec[] = activeTools.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters as unknown as Record<string, unknown>,
      }));

      if (this.config.shouldCompactBeforeTurn) {
        await this.config.shouldCompactBeforeTurn();
      }

      const rawMessages = session.buildContextMessages();
      const messages = this.toolOutputPruner.apply(
        await this.config.extensions.emitContext(rawMessages, ctx),
        session.getSessionId(),
      );

      const assistantMessage = await this.streamTurnWithRetry(
        model,
        systemPrompt,
        messages,
        toolSpecs,
        signal,
      );

      if (
        assistantMessage.stopReason === "error" &&
        !overflowRetried &&
        this.config.onContextOverflow &&
        this.config.adapter.isContextOverflowError(
          assistantMessage,
          model.contextWindow,
        )
      ) {
        overflowRetried = true;
        const compacted = await this.config.onContextOverflow();
        if (compacted) continue;
      }

      session.appendMessage(assistantMessage);
      this.emitAssistantComplete(assistantMessage);

      if (assistantMessage.stopReason === "error" || signal.aborted) {
        break;
      }

      const toolCalls = assistantMessage.content.filter(
        (part): part is ToolCallPart => part.type === "toolCall",
      );

      if (toolCalls.length === 0) {
        await this.config.extensions.emitTurnEnd(
          {
            type: "turn_end",
            turnIndex,
            message: assistantMessage,
            toolResults: [],
          },
          ctx,
        );

        // Completion guard hook: may inject continuation entries to keep going.
        const continuations =
          await this.config.extensions.emitAgentBeforeSettle(
            {
              type: "agent_before_settle",
              outcome: "completed",
              context: {
                pendingMessages: [...this.steeringQueue, ...this.followUpQueue],
              },
            },
            ctx,
          );

        if (continuations.length > 0 && !signal.aborted) {
          for (const entry of continuations) {
            session.appendCustomMessage(entry.customType, entry.content, {
              ...(entry.display !== undefined
                ? { display: entry.display }
                : {}),
              ...(entry.details !== undefined
                ? { details: entry.details }
                : {}),
            });
          }
          turnIndex++;
          continue;
        }
        break;
      }

      const turnToolResults: ToolResultEvent[] = [];
      for (const batch of partitionToolBatches(toolCalls, this.config.cwd)) {
        if (signal.aborted) break;
        const batchStartedAt = Date.now();
        const batchResults =
          batch.parallel && batch.calls.length > 1
            ? await runWithConcurrency(
                batch.calls,
                batch.calls.some((call) => call.name === "rook_agent")
                  ? MAX_PARALLEL_SUBAGENTS
                  : MAX_PARALLEL_READ_TOOLS,
                (call) => this.executeToolCall(call, toolMap, signal, ctx),
              )
            : await runSequential(batch.calls, (call) =>
                this.executeToolCall(call, toolMap, signal, ctx),
              );

        this.runTelemetry.toolMs += Date.now() - batchStartedAt;
        for (const resultEvent of batchResults) {
          this.runTelemetry.toolCalls++;
          if (resultEvent.isError) this.runTelemetry.toolErrors++;
          turnToolResults.push(resultEvent);
          session.appendMessage({
            role: "toolResult",
            toolCallId: resultEvent.toolCallId,
            toolName: resultEvent.toolName,
            content: resultEvent.content,
            ...(resultEvent.details !== undefined
              ? { details: resultEvent.details }
              : {}),
            isError: resultEvent.isError,
            timestamp: Date.now(),
          });
        }

        // If user steered mid-turn, break out of remaining batches to respond.
        if (this.steeringQueue.length > 0) break;
      }

      await this.config.extensions.emitTurnEnd(
        {
          type: "turn_end",
          turnIndex,
          message: assistantMessage,
          toolResults: turnToolResults,
        },
        ctx,
      );

      turnIndex++;
    }
  }

  private async streamTurnWithRetry(
    model: RookModelDescriptor,
    systemPrompt: string,
    messages: RookMessage[],
    tools: LlmToolSpec[],
    signal: AbortSignal,
  ): Promise<AssistantMessage> {
    let attempt = 0;
    const maxTokens = this.config.getMaxOutputTokens?.();
    const cacheRetention = PROMPT_CACHE_RETENTION;
    while (true) {
      let finalMessage: AssistantMessage | undefined;
      try {
        const stream = this.config.adapter.stream({
          model,
          systemPrompt,
          messages,
          tools,
          thinkingLevel: this.config.getThinkingLevel(),
          ...(maxTokens !== undefined ? { maxTokens } : {}),
          ...(cacheRetention !== undefined ? { cacheRetention } : {}),
          sessionId: this.config.getSession().getSessionId(),
          signal,
        });

        let started = false;
        for await (const chunk of stream) {
          if (chunk.type === "start") {
            started = true;
            this.runTelemetry.turns++;
            this.config.onEvent({ type: "model_request_started" });
          } else if (chunk.type === "text_delta") {
            if (!started) {
              started = true;
              this.runTelemetry.turns++;
              this.config.onEvent({ type: "model_request_started" });
            }
            this.config.onEvent({ type: "text_delta", text: chunk.delta });
          } else if (chunk.type === "done" || chunk.type === "error") {
            finalMessage = chunk.message;
          }
        }
      } catch (error) {
        if (
          !signal.aborted &&
          attempt < MAX_RETRIES &&
          this.config.adapter.isRetryableError(error)
        ) {
          attempt++;
          await sleep(BASE_RETRY_DELAY_MS * attempt, signal);
          continue;
        }
        throw error;
      }

      if (!finalMessage) {
        return {
          role: "assistant",
          content: [],
          provider: model.provider,
          model: model.id,
          stopReason: signal.aborted ? "aborted" : "error",
          ...(signal.aborted
            ? {}
            : { errorMessage: "Model stream ended without a final message." }),
          timestamp: Date.now(),
        };
      }

      if (
        finalMessage.stopReason === "error" &&
        !signal.aborted &&
        attempt < MAX_RETRIES &&
        this.config.adapter.isRetryableError(
          new Error(finalMessage.errorMessage ?? ""),
        )
      ) {
        attempt++;
        await sleep(BASE_RETRY_DELAY_MS * attempt, signal);
        continue;
      }

      return finalMessage;
    }
  }

  private async executeToolCall(
    call: ToolCallPart,
    toolMap: Map<string, RookToolDefinition>,
    signal: AbortSignal,
    ctx: ExtensionContext,
  ): Promise<ToolResultEvent> {
    const args = call.arguments ?? {};
    const startedAt = Date.now();

    // Reject unknown or malformed calls before the policy hook: policy.check takes
    // mutation/shell locks that only release on tool_execution_end.
    const tool = toolMap.get(call.name);
    if (!tool) {
      return {
        type: "tool_result",
        toolCallId: call.id,
        toolName: call.name,
        input: args,
        content: [
          { type: "text", text: `Unknown or inactive tool: ${call.name}` },
        ],
        isError: true,
      };
    }

    const validation = validateToolArguments(tool, args);
    if (!validation.ok) {
      return {
        type: "tool_result",
        toolCallId: call.id,
        toolName: call.name,
        input: args,
        content: [{ type: "text", text: validation.message }],
        isError: true,
      };
    }

    // 1. Policy / budget / pre-call hook
    const decision = await this.config.extensions.emitToolCall(
      {
        type: "tool_call",
        toolCallId: call.id,
        toolName: call.name,
        input: args,
      },
      ctx,
    );

    if (decision?.block) {
      const reason =
        decision.reason ?? `Tool '${call.name}' was blocked by policy.`;
      return {
        type: "tool_result",
        toolCallId: call.id,
        toolName: call.name,
        input: args,
        content: [{ type: "text", text: reason }],
        isError: true,
      };
    }

    // 2. Execution start hook & UI event
    await this.config.extensions.emitToolExecutionStart(
      {
        type: "tool_execution_start",
        toolCallId: call.id,
        toolName: call.name,
        args,
      },
      ctx,
    );

    if (call.name !== TASK_CHECKLIST_TOOL_NAME) {
      this.config.onEvent({
        type: "tool_started",
        id: call.id,
        name: call.name,
        summary: summarizeTool(call.name, args),
        ...startDetail(call.name, args),
      });
    }

    // 3. Execute tool
    let rawResult: RookToolResult;
    let isError = false;
    try {
      rawResult = await tool.execute(call.id, args, signal, undefined, ctx);
      isError = Boolean(rawResult.isError);
    } catch (error) {
      isError = true;
      rawResult = {
        content: [
          {
            type: "text",
            text: error instanceof Error ? error.message : String(error),
          },
        ],
        isError: true,
      };
    }

    // 4. Tool result middleware hook (may redact/bound content)
    const finalResultEvent = await this.config.extensions.emitToolResult(
      {
        type: "tool_result",
        toolCallId: call.id,
        toolName: call.name,
        input: args,
        content: rawResult.content,
        ...(rawResult.details !== undefined
          ? { details: rawResult.details }
          : {}),
        isError,
      },
      ctx,
    );

    const durationMs = Date.now() - startedAt;

    // 5. Execution end hook & UI event
    const resultForEnd: RookToolResult = {
      content: finalResultEvent.content,
      ...(finalResultEvent.details !== undefined
        ? { details: finalResultEvent.details }
        : {}),
      isError: finalResultEvent.isError,
    };

    await this.config.extensions.emitToolExecutionEnd(
      {
        type: "tool_execution_end",
        toolCallId: call.id,
        toolName: call.name,
        result: resultForEnd,
        isError: finalResultEvent.isError,
        durationMs,
      },
      ctx,
    );

    if (call.name !== TASK_CHECKLIST_TOOL_NAME) {
      this.config.onEvent({
        type: "tool_finished",
        id: call.id,
        status: finalResultEvent.isError ? "error" : "ok",
        durationMs,
        ...(finalResultEvent.isError && call.name === "rook_inspect"
          ? { error: extractErrorText(finalResultEvent.content) }
          : {}),
        ...finishDetail(call.name, resultForEnd, finalResultEvent.isError),
      });
    }

    return finalResultEvent;
  }

  private emitAssistantComplete(message: AssistantMessage): void {
    const text = message.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("");
    if (text) {
      this.config.onEvent({
        type: "message_complete",
        text,
        stopReason: message.stopReason,
      });
    }
    if (message.usage) {
      this.config.onEvent({
        type: "usage",
        inputTokens:
          message.usage.input +
          (message.usage.cacheRead ?? 0) +
          (message.usage.cacheWrite ?? 0),
        outputTokens: message.usage.output,
        ...(message.usage.cacheRead !== undefined
          ? { cacheReadTokens: message.usage.cacheRead }
          : {}),
        ...(message.usage.cacheWrite !== undefined
          ? { cacheWriteTokens: message.usage.cacheWrite }
          : {}),
        stopReason: message.stopReason,
      });
    }
    if (message.stopReason === "error") {
      this.config.onEvent({
        type: "error",
        message: formatAgentError(
          message.errorMessage ?? "The model request failed.",
        ),
      });
    }
  }

  private extensionContext(): ExtensionContext {
    const session = this.config.getSession();
    return {
      cwd: this.config.cwd,
      sessionId: session.getSessionId(),
      sessionManager: {
        getSessionId: () => session.getSessionId(),
      },
      ui: {
        setStatus: () => {},
      },
    };
  }
}

function summarizeTool(name: string, args: unknown): string {
  if (!args || typeof args !== "object") return name;
  if (name === "rook_inspect") {
    const action = (args as Record<string, unknown>).action;
    return typeof action === "string" ? action : name;
  }
  if (name === "bash") return oneLine(stringArg(args, "command") ?? name);
  const path = stringArg(args, "path");
  if (name === "grep" || name === "find") {
    const pattern = stringArg(args, "pattern");
    return (
      [pattern && oneLine(pattern, 120), path && `in ${path}`]
        .filter(Boolean)
        .join(" ") || name
    );
  }
  if (name === "ls") return path ?? ".";
  return path ?? name;
}

type StartDetail = Partial<Extract<AgentEvent, { type: "tool_started" }>>;
type FinishDetail = Partial<Extract<AgentEvent, { type: "tool_finished" }>>;

function startDetail(name: string, args: unknown): StartDetail {
  if (name === "rook_inspect" || name === "edit") return {};
  if (name === "bash") {
    const command = stringArg(args, "command");
    if (command === undefined) return {};
    const { text, truncated } = bounded(command);
    return { detail: text, ...(truncated ? { truncated: true } : {}) };
  }
  if (name === "write") {
    const content = stringArg(args, "content");
    if (content === undefined) return {};
    const lines = content ? content.split("\n") : [];
    const { text, truncated } = bounded(
      lines.map((line) => `+${line}`).join("\n"),
    );
    return {
      diff: text,
      addedLines: lines.length,
      ...(truncated ? { truncated: true } : {}),
    };
  }
  if (name === "read" || name === "find" || name === "ls") {
    const path = stringArg(args, "path") ?? ".";
    const { text, truncated } = bounded(path);
    return { detail: text, ...(truncated ? { truncated: true } : {}) };
  }
  const json = redactedArgsJson(args);
  if (!json) return {};
  const { text, truncated } = bounded(json);
  return { detail: text, ...(truncated ? { truncated: true } : {}) };
}

function finishDetail(
  name: string,
  result: RookToolResult,
  isError: boolean,
): FinishDetail {
  const details =
    result.details && typeof result.details === "object"
      ? (result.details as Record<string, unknown>)
      : undefined;
  const firstChangedLine =
    typeof details?.firstChangedLine === "number"
      ? details.firstChangedLine
      : undefined;
  const fullOutputPath =
    typeof details?.fullOutputPath === "string"
      ? details.fullOutputPath
      : undefined;
  const rawDiff = typeof details?.diff === "string" ? details.diff : undefined;
  if (rawDiff) {
    const { text, truncated } = bounded(rawDiff);
    const counts = countDiffLines(rawDiff);
    return {
      diff: text,
      addedLines: counts.addedLines,
      removedLines: counts.removedLines,
      ...(firstChangedLine !== undefined ? { firstChangedLine } : {}),
      ...(truncated ? { truncated: true } : {}),
    };
  }
  if (!OUTPUT_VISIBLE_TOOLS.has(name) && !isError) return {};
  const rawOutput = resultText(result);
  if (!rawOutput) {
    return {
      ...(fullOutputPath ? { fullOutputPath } : {}),
    };
  }
  const { text, truncated } = bounded(rawOutput);
  return {
    output: text,
    ...(fullOutputPath ? { fullOutputPath } : {}),
    ...(truncated ? { truncated: true } : {}),
  };
}

function extractErrorText(content: readonly ToolResultContentPart[]): string {
  const text = content
    .filter((p) => p.type === "text")
    .map((p) => p.text)
    .join(" ")
    .trim();
  return oneLine(text || "Tool failed.", 180);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

interface ToolBatch {
  parallel: boolean;
  calls: ToolCallPart[];
  /** Set for parallel edit batches: each edit targets a distinct path. */
  editPaths?: Set<string>;
}

export function partitionToolBatches(
  calls: readonly ToolCallPart[],
  cwd: string,
): ToolBatch[] {
  const batches: ToolBatch[] = [];
  for (const call of calls) {
    const last = batches.at(-1);
    if (CONCURRENT_SAFE_TOOLS.has(call.name)) {
      if (last?.parallel && !last.editPaths) last.calls.push(call);
      else batches.push({ parallel: true, calls: [call] });
      continue;
    }
    const path = EDIT_TOOLS.has(call.name) ? editTarget(call, cwd) : undefined;
    if (path && last?.editPaths && !last.editPaths.has(path)) {
      last.editPaths.add(path);
      last.calls.push(call);
    } else if (path) {
      batches.push({
        parallel: true,
        calls: [call],
        editPaths: new Set([path]),
      });
    } else {
      batches.push({ parallel: false, calls: [call] });
    }
  }
  return batches;
}

function editTarget(call: ToolCallPart, cwd: string): string | undefined {
  const path = call.arguments?.path;
  return typeof path === "string" && path ? resolve(cwd, path) : undefined;
}

async function runSequential<T, R>(
  items: readonly T[],
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  for (const item of items) {
    results.push(await fn(item));
  }
  return results;
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(limit, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const index = nextIndex++;
        results[index] = await fn(items[index]!);
      }
    }),
  );
  return results;
}
