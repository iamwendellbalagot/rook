import { describe, expect, it } from "vitest";
import {
  estimateTokens,
  restoredInputTokens,
} from "../../src/runtime/gateway-helpers.js";
import { RookSessionStore } from "../../src/runtime/session-store.js";

function assistant(usage?: {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}) {
  return {
    role: "assistant" as const,
    content: [{ type: "text" as const, text: "reply" }],
    provider: "test",
    model: "test-model",
    api: "openai-completions",
    stopReason: "stop" as const,
    timestamp: 2,
    ...(usage ? { usage: { ...usage, totalTokens: 0 } } : {}),
  };
}

describe("restoredInputTokens", () => {
  it("is null for a branch with no provider usage", () => {
    const session = RookSessionStore.inMemory(process.cwd());
    session.appendMessage({ role: "user", content: "hi", timestamp: 1 });
    session.appendMessage(assistant());
    expect(restoredInputTokens(session)).toBeNull();
  });

  it("counts cached input the same way live turns do", () => {
    const session = RookSessionStore.inMemory(process.cwd());
    session.appendMessage({ role: "user", content: "hi", timestamp: 1 });
    session.appendMessage(
      assistant({
        input: 1_000,
        output: 10,
        cacheRead: 40_000,
        cacheWrite: 500,
      }),
    );
    expect(restoredInputTokens(session)).toBe(41_500);
  });

  it("uses the latest request that reported usage", () => {
    const session = RookSessionStore.inMemory(process.cwd());
    session.appendMessage({ role: "user", content: "hi", timestamp: 1 });
    session.appendMessage(assistant({ input: 5_000, output: 10 }));
    session.appendMessage({ role: "user", content: "more", timestamp: 3 });
    session.appendMessage(assistant({ input: 9_000, output: 10 }));
    expect(restoredInputTokens(session)).toBe(9_000);
  });

  it("re-estimates after a compaction because stored usage predates it", () => {
    const session = RookSessionStore.inMemory(process.cwd());
    session.appendMessage({ role: "user", content: "hi", timestamp: 1 });
    session.appendMessage(assistant({ input: 120_000, output: 10 }));
    session.appendCompaction("Short summary of earlier work.");
    session.appendMessage({ role: "user", content: "next", timestamp: 4 });

    expect(restoredInputTokens(session)).toBe(
      estimateTokens(session.buildContextMessages()),
    );
    expect(restoredInputTokens(session)).toBeLessThan(120_000);
  });
});
