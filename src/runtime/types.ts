import type { Static, TSchema } from "typebox";
import type {
  AssistantMessage,
  RookMessage,
  ToolResultContentPart,
} from "./llm-types.js";

/**
 * Rook-owned tool, session-branch, and extension/middleware types.
 *
 * Replaces `@earendil-works/pi-coding-agent` types (`defineTool`,
 * `InlineExtension`, `ExtensionAPI`, `ExtensionContext`, `ToolResultEvent`,
 * `isBashToolResult`, `isToolCallEventType`) across all Rook tools, policies,
 * memory modules, and PLYTH integrations.
 */

export interface RookToolResult<TDetails = unknown> {
  content: ToolResultContentPart[];
  details?: TDetails;
  isError?: boolean;
}

export type RookToolUpdateCallback<TDetails = unknown> = (
  partialResult: RookToolResult<TDetails>,
) => void;

export interface ExtensionContext {
  cwd: string;
  sessionId?: string;
  sessionManager: {
    getSessionId(): string;
  };
  ui: {
    setStatus(key: string, value: string | undefined): void;
  };
}

export interface RookToolDefinition<
  TParameters extends TSchema = TSchema,
  TDetails = unknown,
> {
  name: string;
  label: string;
  description: string;
  promptSnippet?: string;
  promptGuidelines?: readonly string[];
  parameters: TParameters;
  execute(
    toolCallId: string,
    params: Static<TParameters>,
    signal?: AbortSignal,
    onUpdate?: RookToolUpdateCallback<TDetails>,
    ctx?: ExtensionContext,
  ): Promise<RookToolResult<TDetails>>;
}

/** Identity helper preserving full TypeBox static inference for tool definitions. */
export function defineTool<TParameters extends TSchema, TDetails = unknown>(
  definition: RookToolDefinition<TParameters, TDetails>,
): RookToolDefinition<TParameters, TDetails> {
  return definition;
}

// ---------------------------------------------------------------------------
// Session branch entry types (compatible with Pi JSONL & RookSessionStore)
// ---------------------------------------------------------------------------

export interface SessionMessageEntry {
  type: "message";
  id: string;
  parentId: string | null;
  timestamp: string;
  message: RookMessage;
}

export interface SessionCustomEntry {
  type: "custom";
  id: string;
  parentId: string | null;
  timestamp: string;
  customType: string;
  data?: unknown;
}

export interface SessionCustomMessageEntry {
  type: "custom_message";
  id: string;
  parentId: string | null;
  timestamp: string;
  customType: string;
  content: string | ToolResultContentPart[];
  display?: boolean;
  details?: unknown;
}

export interface SessionCompactionEntry {
  type: "compaction";
  id: string;
  parentId: string | null;
  timestamp: string;
  summary: string;
  firstKeptEntryId?: string;
  tokensBefore?: number;
  details?: unknown;
}

export interface SessionBranchSummaryEntry {
  type: "branch_summary";
  id: string;
  parentId: string | null;
  timestamp: string;
  summary: string;
  fromId?: string;
}

export interface SessionModelChangeEntry {
  type: "model_change";
  id: string;
  parentId: string | null;
  timestamp: string;
  provider: string;
  modelId: string;
}

export interface SessionThinkingChangeEntry {
  type: "thinking_level_change";
  id: string;
  parentId: string | null;
  timestamp: string;
  thinkingLevel: string;
}

export type SessionEntry =
  | SessionMessageEntry
  | SessionCustomEntry
  | SessionCustomMessageEntry
  | SessionCompactionEntry
  | SessionBranchSummaryEntry
  | SessionModelChangeEntry
  | SessionThinkingChangeEntry;

export interface SessionBranchReader {
  getBranch(): readonly SessionEntry[];
  appendCustomEntry(customType: string, data?: unknown): string;
}

// ---------------------------------------------------------------------------
// Model registry seam (for workspace-models.ts and model management)
// ---------------------------------------------------------------------------

export interface ProviderRegistrationConfig {
  name?: string;
  baseUrl?: string;
  apiKey?: string;
  api?: string;
  authHeader?: boolean;
  headers?: Record<string, string>;
  models?: {
    id: string;
    name: string;
    api?: string;
    baseUrl?: string;
    reasoning: boolean;
    input: ("text" | "image")[];
    cost: {
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
    };
    contextWindow: number;
    maxTokens: number;
  }[];
}

export interface ModelRegistryLike {
  registerProvider(
    providerId: string,
    config: ProviderRegistrationConfig,
  ): void;
  unregisterProvider(providerId: string): void;
}

// ---------------------------------------------------------------------------
// Extension / Middleware lifecycle event types
// ---------------------------------------------------------------------------

export interface BeforeAgentStartEvent {
  type: "before_agent_start";
  prompt?: string;
  systemPrompt: string;
  messageType?: "user" | "steer" | "followUp" | "custom";
  message?: unknown;
  systemPromptOptions?: {
    skills?: readonly { name: string }[];
  };
}

export interface BeforeAgentStartResult {
  systemPrompt?: string;
  message?: {
    customType: string;
    content: string;
    display?: boolean;
    details?: unknown;
  };
}

export type BeforeAgentStartEventResult = BeforeAgentStartResult;

export interface ContextEvent {
  type: "context";
  messages: RookMessage[];
}

export interface ContextResult {
  messages?: RookMessage[];
}

export interface ToolCallEvent {
  type: "tool_call";
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
}

export interface ToolCallResult {
  block?: boolean;
  reason?: string;
}

export interface ToolExecutionStartEvent {
  type: "tool_execution_start";
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
}

export interface ToolResultEvent {
  type: "tool_result";
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
  content: ToolResultContentPart[];
  details?: unknown;
  structuredContent?: unknown;
  isError: boolean;
}

export interface ToolResultOverride {
  content?: ToolResultContentPart[];
  details?: unknown;
  structuredContent?: unknown;
  isError?: boolean;
}

export interface ToolExecutionEndEvent {
  type: "tool_execution_end";
  toolCallId: string;
  toolName: string;
  result?: RookToolResult;
  isError: boolean;
  durationMs?: number;
}

export interface TurnEndEvent {
  type: "turn_end";
  turnIndex: number;
  message: AssistantMessage;
  toolResults: ToolResultEvent[];
}

export interface AgentBeforeSettleEvent {
  type: "agent_before_settle";
  outcome: "completed" | "aborted" | "error";
  context: {
    pendingMessages: readonly unknown[];
  };
}

export interface AgentBeforeSettleResult {
  entries?: {
    type: "custom_message";
    customType: string;
    content: string;
    display?: boolean;
    details?: unknown;
  }[];
}

export interface AgentSettledEvent {
  type: "agent_settled";
  aborted: boolean;
  outcome?: "completed" | "aborted" | "error";
}

export interface SessionLifecycleEvent {
  type:
    | "session_start"
    | "session_before_switch"
    | "session_before_fork"
    | "session_before_compact"
    | "session_compact";
}

export interface ExtensionEventMap {
  session_start: { event: SessionLifecycleEvent; result: void };
  session_before_switch: { event: SessionLifecycleEvent; result: void };
  session_before_fork: { event: SessionLifecycleEvent; result: void };
  session_before_compact: { event: SessionLifecycleEvent; result: void };
  session_compact: { event: SessionLifecycleEvent; result: void };
  before_agent_start: {
    event: BeforeAgentStartEvent;
    result: BeforeAgentStartResult | void;
  };
  context: { event: ContextEvent; result: ContextResult | void };
  tool_call: { event: ToolCallEvent; result: ToolCallResult | void };
  tool_execution_start: { event: ToolExecutionStartEvent; result: void };
  tool_result: { event: ToolResultEvent; result: ToolResultOverride | void };
  tool_execution_end: { event: ToolExecutionEndEvent; result: void };
  turn_end: { event: TurnEndEvent; result: void };
  agent_before_settle: {
    event: AgentBeforeSettleEvent;
    result: AgentBeforeSettleResult | void;
  };
  agent_settled: { event: AgentSettledEvent; result: void };
}

export type ExtensionEventName = keyof ExtensionEventMap;

export type ExtensionEventHandler<K extends ExtensionEventName> = (
  event: ExtensionEventMap[K]["event"],
  ctx: ExtensionContext,
) => ExtensionEventMap[K]["result"] | Promise<ExtensionEventMap[K]["result"]>;

export interface ExtensionAPI {
  on<K extends ExtensionEventName>(
    event: K,
    handler: ExtensionEventHandler<K>,
  ): () => void;
}

export type InlineExtensionFactory = (api: ExtensionAPI) => void;
export type ExtensionFactory = InlineExtensionFactory;

export type InlineExtension =
  | InlineExtensionFactory
  | {
      name: string;
      factory(api: ExtensionAPI): void;
    };

// ---------------------------------------------------------------------------
// Type guards (replacing pi-coding-agent helpers)
// ---------------------------------------------------------------------------

export function isToolCallEventType(
  toolName: "bash",
  event: ToolCallEvent,
): event is ToolCallEvent & {
  toolName: "bash";
  input: { command: string; timeout?: number; expect?: unknown };
};
export function isToolCallEventType<TName extends string>(
  toolName: TName,
  event: ToolCallEvent,
): event is ToolCallEvent & { toolName: TName };
export function isToolCallEventType(
  toolName: string,
  event: ToolCallEvent,
): boolean {
  return event.toolName === toolName;
}

export function isBashToolResult(
  event: ToolResultEvent,
): event is ToolResultEvent & {
  toolName: "bash";
  input: { command?: string; timeout?: number; expect?: unknown };
} {
  return event.toolName === "bash";
}
