import type { RookMessage, ToolResultMessage } from "./llm-types.js";

/**
 * `read` is deliberately absent: its repeated windows are deduplicated against
 * context, so its text has to stay in the conversation.
 */
const PRUNABLE_TOOLS = new Set(["bash", "rook_inspect", "rook_search"]);
const MIN_PRUNABLE_CHARS = 2_000;
const KEEP_RECENT_ASSISTANT_TURNS = 6;
/** Matches the auto-compaction ceiling: pruning rewrites history, so it waits for a compaction boundary. */
const PRUNE_WATERMARK_TOKENS = 110_000;
const PRUNE_STEP_TOKENS = 40_000;

/**
 * Replaces stale, bulky tool output with a one-line stub in the outgoing request.
 *
 * Each batch rewrites earlier history and invalidates the provider's cached prefix
 * from its earliest pruned result, so pruning starts only near the compaction
 * ceiling; ordinary runs keep a stable prefix. The session log itself is never modified.
 */
export class ToolOutputPruner {
  private readonly pruned = new Set<string>();
  private sessionId: string | undefined;
  private lastBatchTokens: number | undefined;

  apply(messages: RookMessage[], sessionId: string): RookMessage[] {
    if (sessionId !== this.sessionId) {
      this.sessionId = sessionId;
      this.pruned.clear();
      this.lastBatchTokens = undefined;
    }
    const tokens = estimateTokens(messages);
    if (tokens < PRUNE_WATERMARK_TOKENS) {
      this.lastBatchTokens = undefined;
    } else if (
      this.lastBatchTokens === undefined ||
      tokens >= this.lastBatchTokens + PRUNE_STEP_TOKENS
    ) {
      this.collect(messages);
      this.lastBatchTokens = tokens;
    }
    if (this.pruned.size === 0) return messages;
    return messages.map((message) =>
      message.role === "toolResult" && this.pruned.has(message.toolCallId)
        ? stub(message)
        : message,
    );
  }

  private collect(messages: readonly RookMessage[]): void {
    const recentStart = recentTurnsStart(messages);
    for (let index = 0; index < recentStart; index++) {
      const message = messages[index]!;
      if (
        message.role !== "toolResult" ||
        this.pruned.has(message.toolCallId) ||
        !PRUNABLE_TOOLS.has(message.toolName) ||
        messageChars(message) < MIN_PRUNABLE_CHARS
      ) {
        continue;
      }
      this.pruned.add(message.toolCallId);
    }
  }
}

/** Index of the assistant turn that starts the recent window; earlier results may be pruned. */
function recentTurnsStart(messages: readonly RookMessage[]): number {
  let assistantTurns = 0;
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]!.role !== "assistant") continue;
    assistantTurns++;
    if (assistantTurns === KEEP_RECENT_ASSISTANT_TURNS) return index;
  }
  return 0;
}

function stub(message: ToolResultMessage): ToolResultMessage {
  const details = message.details as { fullOutputPath?: unknown } | undefined;
  const log =
    typeof details?.fullOutputPath === "string"
      ? ` Full output: ${details.fullOutputPath}.`
      : "";
  return {
    ...message,
    content: [
      {
        type: "text",
        text: `[${message.toolName} output pruned to save context (${messageChars(message)} chars).${log} Run it again or inspect it if the details are needed.]`,
      },
    ],
  };
}

function estimateTokens(messages: readonly RookMessage[]): number {
  let chars = 0;
  for (const message of messages) chars += messageChars(message);
  return Math.ceil(chars / 4);
}

function messageChars(message: RookMessage): number {
  const content: unknown = message.content;
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  return content.reduce(
    (sum: number, part: unknown) => sum + partChars(part),
    0,
  );
}

function partChars(part: unknown): number {
  if (typeof part !== "object" || part === null) return 0;
  const value = part as Record<string, unknown>;
  switch (value.type) {
    case "text":
      return typeof value.text === "string" ? value.text.length : 0;
    case "thinking":
      return typeof value.thinking === "string" ? value.thinking.length : 0;
    case "toolCall":
      return JSON.stringify(value.arguments ?? {}).length;
    default:
      // Images and provider signatures are not text the model re-reads.
      return 0;
  }
}
