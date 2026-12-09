import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI } from "../../src/runtime/types.js";
import type { RookMessage } from "../../src/runtime/llm-types.js";
import { ToolOutputPruner } from "../../src/runtime/tool-output-pruner.js";
import { FileReadTracker } from "../../src/runtime/tools/file-state.js";
import { createBuiltinFsTools } from "../../src/runtime/tools/fs-tools.js";
import {
  RookSessionStore,
  compactionKeepBoundary,
} from "../../src/runtime/session-store.js";
import {
  TaskState,
  createTaskStateExtension,
  summarizeTaskState,
} from "../../src/pi/task-state.js";
import { buildBaseSystemPrompt } from "../../src/runtime/prompt-builder.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});

const BIG = "output line\n".repeat(2_000);

function turn(index: number, toolName: string, text: string): RookMessage[] {
  const id = `call-${index}`;
  return [
    {
      role: "assistant",
      content: [{ type: "toolCall", id, name: toolName, arguments: {} }],
      stopReason: "toolUse",
      timestamp: index,
    },
    {
      role: "toolResult",
      toolCallId: id,
      toolName,
      content: [{ type: "text", text }],
      isError: false,
      timestamp: index,
    },
  ];
}

describe("ToolOutputPruner", () => {
  it("leaves a short conversation untouched", () => {
    const messages = [...turn(1, "bash", BIG)];
    const pruner = new ToolOutputPruner();
    expect(pruner.apply(messages, "s")).toBe(messages);
  });

  it("prunes stale bulky command output past the watermark but keeps recent turns and reads", () => {
    const messages: RookMessage[] = [
      { role: "user", content: "start", timestamp: 0 },
      ...turn(1, "read", BIG),
      ...turn(2, "bash", BIG),
    ];
    for (let index = 3; index <= 50; index++) {
      messages.push(...turn(index, "bash", BIG));
    }
    const original = JSON.stringify(messages);

    const pruned = new ToolOutputPruner().apply(messages, "s");

    const staleBash = pruned.find(
      (message) =>
        message.role === "toolResult" && message.toolCallId === "call-2",
    );
    expect(staleBash).toMatchObject({
      content: [{ type: "text", text: expect.stringContaining("pruned") }],
    });
    const staleRead = pruned.find(
      (message) =>
        message.role === "toolResult" && message.toolCallId === "call-1",
    );
    expect(staleRead).toMatchObject({
      content: [{ type: "text", text: BIG }],
    });
    const recent = pruned.find(
      (message) =>
        message.role === "toolResult" && message.toolCallId === "call-50",
    );
    expect(recent).toMatchObject({ content: [{ type: "text", text: BIG }] });
    expect(JSON.stringify(messages)).toBe(original);
  });

  it("keeps the stub stable across later turns and points to a spilled log", () => {
    const messages: RookMessage[] = [];
    for (let index = 1; index <= 50; index++) {
      const [call, result] = turn(index, "bash", BIG);
      if (index === 2) {
        messages.push(call!, {
          ...result!,
          details: { fullOutputPath: "/tmp/rook-bash-x.log" },
        } as RookMessage);
      } else messages.push(call!, result!);
    }
    const pruner = new ToolOutputPruner();
    const first = pruner.apply(messages, "s");
    messages.push(...turn(51, "bash", BIG));
    const second = pruner.apply(messages, "s");
    const stubText = (list: RookMessage[]) =>
      list.find(
        (message) =>
          message.role === "toolResult" && message.toolCallId === "call-2",
      );
    expect(stubText(second)).toEqual(stubText(first));
    expect(JSON.stringify(stubText(first))).toContain("/tmp/rook-bash-x.log");
  });
});

describe("compactionKeepBoundary", () => {
  it("never starts the kept history on a tool result", () => {
    const store = RookSessionStore.inMemory(process.cwd());
    const ids: string[] = [];
    ids.push(
      store.appendMessage({ role: "user", content: "u0", timestamp: 0 }),
    );
    ids.push(
      store.appendMessage({
        role: "assistant",
        content: [
          { type: "toolCall", id: "a", name: "read", arguments: {} },
          { type: "toolCall", id: "b", name: "read", arguments: {} },
        ],
        stopReason: "toolUse",
        timestamp: 1,
      }),
    );
    ids.push(
      store.appendMessage({
        role: "toolResult",
        toolCallId: "a",
        toolName: "read",
        content: [{ type: "text", text: "a" }],
        isError: false,
        timestamp: 2,
      }),
    );
    ids.push(
      store.appendMessage({
        role: "toolResult",
        toolCallId: "b",
        toolName: "read",
        content: [{ type: "text", text: "b" }],
        isError: false,
        timestamp: 3,
      }),
    );
    ids.push(
      store.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: "done" }],
        stopReason: "stop",
        timestamp: 4,
      }),
    );
    ids.push(
      store.appendMessage({ role: "user", content: "u1", timestamp: 5 }),
    );
    ids.push(
      store.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        stopReason: "stop",
        timestamp: 6,
      }),
    );

    const boundary = compactionKeepBoundary(store.getBranch());
    expect(boundary).toBe(ids[1]);
  });

  it("does not compact very short histories", () => {
    const store = RookSessionStore.inMemory(process.cwd());
    store.appendMessage({ role: "user", content: "only", timestamp: 0 });
    expect(compactionKeepBoundary(store.getBranch())).toBeUndefined();
  });
});

describe("read window deduplication", () => {
  it("returns a short note for an unchanged repeat and reads again after edits or compaction", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rook-read-dedupe-"));
    dirs.push(dir);
    const fileTracker = new FileReadTracker();
    const read = createBuiltinFsTools(dir, { fileTracker }).find(
      (tool) => tool.name === "read",
    )!;
    await writeFile(join(dir, "a.ts"), "export const a = 1;\n");

    const first = await read.execute("r1", { path: "a.ts" });
    expect(first.details).not.toMatchObject({ unchanged: true });
    const repeat = await read.execute("r2", { path: "a.ts" });
    expect(repeat.details).toMatchObject({ unchanged: true });
    expect((repeat.content[0] as { text: string }).text).toContain(
      "Unchanged since the earlier read",
    );

    await writeFile(join(dir, "a.ts"), "export const a = 2;\n");
    const afterEdit = await read.execute("r3", { path: "a.ts" });
    expect((afterEdit.content[0] as { text: string }).text).toContain("a = 2");

    fileTracker.forgetReadWindows();
    const afterCompaction = await read.execute("r4", { path: "a.ts" });
    expect(afterCompaction.details).not.toMatchObject({ unchanged: true });
  });
});

describe("task handoff and rook_task summary", () => {
  it("summarizes only unresolved operations and omits succeeded ones", async () => {
    const root = await mkdtemp(join(tmpdir(), "rook-task-summary-"));
    dirs.push(root);
    const state = new TaskState(root);
    await state.bind("/workspace", "summary");
    await state.update({ goal: "Ship the fix", remaining: ["Verify"] });
    await state.started("ok", "edit");
    await state.finished("ok", false);
    await state.started("bad", "bash");
    await state.finished("bad", true);

    const summary = summarizeTaskState(state.snapshot());
    expect(summary).toMatchObject({
      status: "active",
      goal: "Ship the fix",
      remaining: ["Verify"],
      unresolvedOperations: [{ id: "bad", tool: "bash", status: "failed" }],
      succeededOperations: 1,
    });
  });

  it("prepends a handoff whose content does not change when only the revision moves", async () => {
    const root = await mkdtemp(join(tmpdir(), "rook-task-stable-"));
    dirs.push(root);
    const state = new TaskState(root);
    await state.bind("/workspace", "stable");
    await state.update({ goal: "Keep prefix stable", remaining: ["Finish"] });
    const handlers = new Map<string, (...args: any[]) => unknown>();
    const extension = createTaskStateExtension(state);
    if (typeof extension === "function")
      throw new Error("Expected inline extension");
    extension.factory({
      on: (event: string, handler: (...args: any[]) => unknown) => {
        handlers.set(event, handler);
      },
    } as unknown as ExtensionAPI);

    handlers.get("session_compact")?.({});
    const history = [{ role: "user", content: "hi", timestamp: 0 }];
    const first = handlers.get("context")?.({ messages: history }) as {
      messages: Array<{ customType?: string; content: string }>;
    };
    await state.update({ goal: "Keep prefix stable" });
    const second = handlers.get("context")?.({ messages: history }) as {
      messages: Array<{ customType?: string; content: string }>;
    };

    expect(first.messages[0]?.customType).toBe("rook-task-handoff");
    expect(second.messages[0]?.content).toBe(first.messages[0]?.content);
    expect(first.messages[0]?.content).not.toContain('"revision"');
    expect(first.messages.at(-1)).toEqual(history[0]);
  });
});

describe("base system prompt", () => {
  it("does not repeat the tool list that is already sent as tool schemas", () => {
    const prompt = buildBaseSystemPrompt({ cwd: "/repo" });
    expect(prompt).not.toContain("Available tools");
    expect(prompt).toContain("Current working directory: /repo");
  });
});
