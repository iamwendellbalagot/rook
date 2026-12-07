/**
 * Rook-owned LLM, message, usage, and streaming contracts.
 *
 * No `@earendil-works/pi-ai` (or any other provider SDK) types may leak past
 * `src/runtime/pi-ai-adapter.ts`. Swapping out `pi-ai` in the future only
 * requires replacing that adapter.
 */

export type ThinkingLevel =
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh";

/**
 * Provider wire metadata (signatures, encrypted reasoning, item IDs, redaction)
 * must survive the round trip through session history. Dropping it breaks
 * Anthropic message threads, OpenAI/Codex reasoning and item continuity, and
 * Gemini thought chains, and forces full re-prefill on every tool turn.
 */
export interface TextPart {
  type: "text";
  text: string;
  textSignature?: string;
}

export interface ThinkingPart {
  type: "thinking";
  thinking: string;
  thinkingSignature?: string;
  redacted?: boolean;
  /** Legacy field from sessions written before wire metadata was preserved. */
  signature?: string;
}

export interface ImagePart {
  type: "image";
  data: string;
  mimeType: string;
}

export interface ToolCallPart {
  type: "toolCall";
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  thoughtSignature?: string;
  namespace?: string;
}

export type UserContentPart = TextPart | ImagePart;
export type AssistantContentPart = TextPart | ThinkingPart | ToolCallPart;
export type ToolResultContentPart = TextPart | ImagePart;

export interface TokenUsage {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens?: number;
}

export type StopReason =
  | "stop"
  | "length"
  | "toolUse"
  | "error"
  | "aborted"
  | "deferred";

export interface UserMessage {
  role: "user";
  content: string | UserContentPart[];
  timestamp: number;
}

export interface AssistantMessage {
  role: "assistant";
  content: AssistantContentPart[];
  provider?: string;
  model?: string;
  api?: string;
  usage?: TokenUsage;
  stopReason: StopReason;
  errorMessage?: string;
  /** Provider thinking level used for this reply (managed-effort replay). */
  providerThinkingLevel?: string;
  timestamp: number;
}

export interface ToolResultMessage {
  role: "toolResult";
  toolCallId: string;
  toolName: string;
  content: ToolResultContentPart[];
  details?: unknown;
  structuredContent?: unknown;
  nestedCalls?: unknown;
  isError: boolean;
  timestamp: number;
}

export interface CustomContextMessage {
  role: "custom";
  customType: string;
  content: string | UserContentPart[];
  display?: boolean;
  details?: unknown;
  timestamp: number;
}

export type RookMessage =
  | UserMessage
  | AssistantMessage
  | ToolResultMessage
  | CustomContextMessage;

export interface RookModelDescriptor {
  provider: string;
  id: string;
  name: string;
  api?: string;
  baseUrl?: string;
  reasoning: boolean;
  input: ("text" | "image")[];
  contextWindow: number;
  maxTokens: number;
  cost?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  };
}

export interface LlmToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export type LlmStreamChunk =
  | { type: "start" }
  | { type: "text_delta"; delta: string }
  | { type: "thinking_delta"; delta: string }
  | { type: "tool_call_delta"; id: string; name?: string; argsDelta?: string }
  | { type: "done"; message: AssistantMessage }
  | { type: "error"; message: AssistantMessage };

export type CacheRetention = "none" | "short" | "long";

export interface LlmStreamRequest {
  model: RookModelDescriptor;
  systemPrompt: string;
  messages: RookMessage[];
  tools: LlmToolSpec[];
  thinkingLevel?: ThinkingLevel;
  cacheRetention?: CacheRetention;
  maxTokens?: number;
  sessionId?: string;
  signal?: AbortSignal;
}

export interface RookLlmProviderAdapter {
  stream(request: LlmStreamRequest): AsyncIterable<LlmStreamChunk>;
  releaseSession?(sessionId: string): void;
  isContextOverflowError(
    message: AssistantMessage,
    contextWindow: number,
  ): boolean;
  isRetryableError(error: unknown): boolean;
}
