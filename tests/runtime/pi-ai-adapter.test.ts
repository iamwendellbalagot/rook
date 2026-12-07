import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AssistantMessage as PiAssistantMessage } from "@earendil-works/pi-ai";
import type { RookMessage } from "../../src/runtime/llm-types.js";
import {
  FileCredentialStore,
  fromPiAssistantMessage,
  toPiMessages,
} from "../../src/runtime/pi-ai-adapter.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("assistant wire metadata round trip", () => {
  it("keeps signatures, redaction, item IDs, and thinking level across history replay", () => {
    const assistant: RookMessage = {
      role: "assistant",
      content: [
        {
          type: "thinking",
          thinking: "reasoning",
          thinkingSignature: '{"type":"reasoning","id":"rs_1"}',
        },
        {
          type: "thinking",
          thinking: "",
          redacted: true,
          thinkingSignature: "enc",
        },
        { type: "text", text: "answer", textSignature: '{"v":1,"id":"msg_1"}' },
        {
          type: "toolCall",
          id: "call_1|fc_1",
          name: "read",
          arguments: { path: "a.ts" },
          thoughtSignature: "c2ln",
          namespace: "tools",
        },
      ],
      api: "openai-responses",
      provider: "openai",
      model: "gpt-6-luna",
      providerThinkingLevel: "high",
      stopReason: "toolUse",
      timestamp: 1,
    };

    const [replayed] = toPiMessages([assistant]) as PiAssistantMessage[];
    expect(replayed?.content).toEqual([
      {
        type: "thinking",
        thinking: "reasoning",
        thinkingSignature: '{"type":"reasoning","id":"rs_1"}',
      },
      {
        type: "thinking",
        thinking: "",
        thinkingSignature: "enc",
        redacted: true,
      },
      { type: "text", text: "answer", textSignature: '{"v":1,"id":"msg_1"}' },
      {
        type: "toolCall",
        id: "call_1|fc_1",
        name: "read",
        arguments: { path: "a.ts" },
        thoughtSignature: "c2ln",
        namespace: "tools",
      },
    ]);
    expect(replayed?.providerThinkingLevel).toBe("high");

    const restored = fromPiAssistantMessage(replayed!);
    expect(restored.content).toEqual(assistant.content);
    expect(restored.providerThinkingLevel).toBe("high");
  });

  it("maps legacy thinking signatures written before the field was renamed", () => {
    const legacy: RookMessage = {
      role: "assistant",
      content: [{ type: "thinking", thinking: "t", signature: "sig" }],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude",
      stopReason: "stop",
      timestamp: 1,
    };
    const [replayed] = toPiMessages([legacy]) as PiAssistantMessage[];
    expect(replayed?.content).toEqual([
      { type: "thinking", thinking: "t", thinkingSignature: "sig" },
    ]);
  });
});

describe("FileCredentialStore", () => {
  it("reflects external credential changes and never clobbers malformed files", async () => {
    const root = await mkdtemp(join(tmpdir(), "rook-auth-"));
    roots.push(root);
    const path = join(root, "auth.json");
    await writeFile(
      path,
      JSON.stringify({ a: { type: "api_key", key: "one" } }),
    );
    const store = new FileCredentialStore(path);

    expect(await store.read("a")).toEqual({ type: "api_key", key: "one" });
    expect(await store.read("a")).toEqual({ type: "api_key", key: "one" });

    await writeFile(
      path,
      JSON.stringify({ a: { type: "api_key", key: "longer-two" } }),
    );
    expect(await store.read("a")).toEqual({
      type: "api_key",
      key: "longer-two",
    });

    await store.modify("b", async () => ({ type: "api_key", key: "three" }));
    expect(
      (await store.list()).map((entry) => entry.providerId).sort(),
    ).toEqual(["a", "b"]);

    await writeFile(path, "{ not json");
    await expect(store.read("a")).rejects.toThrow();
    await expect(
      store.modify("c", async () => ({ type: "api_key", key: "four" })),
    ).rejects.toThrow();
    expect(await readFile(path, "utf8")).toBe("{ not json");
  });
});
