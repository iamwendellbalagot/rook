import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "../../src/runtime/types.js";
import { afterEach, expect, it } from "vitest";
import {
  createTaskStateExtension,
  TaskState,
} from "../../src/pi/task-state.js";
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});
it("restores structured handoffs and marks unfinished tools interrupted, without replay", async () => {
  const root = await mkdtemp(join(tmpdir(), "rook-task-"));
  roots.push(root);
  const state = new TaskState(root);
  await state.bind("/workspace", "session-a");
  await state.update({
    goal: "Fix retry behavior",
    constraints: ["Preserve user changes"],
    remaining: ["Verify final diff"],
  });
  await state.started("unknown-result", "bash");
  await state.started("read", "read");
  await state.finished("read", false);
  await state.flush();
  const resumed = new TaskState(root);
  await resumed.bind("/workspace", "session-a");
  expect(resumed.snapshot()).toMatchObject({
    goal: "Fix retry behavior",
    constraints: ["Preserve user changes"],
    operations: [
      { id: "unknown-result", tool: "bash", status: "interrupted" },
      { id: "read", tool: "read", status: "succeeded" },
    ],
  });
  await resumed.bind("/workspace", "session-b");
  expect(resumed.snapshot().goal).toBe("");
  await expect(
    resumed.update({ remaining: ["x".repeat(1001)] }),
  ).rejects.toThrow("limit");
});

it("bounds long provider tool-call IDs and tool names instead of aborting the run", async () => {
  const root = await mkdtemp(join(tmpdir(), "rook-task-long-ids-"));
  roots.push(root);
  const longId = `call_${"a".repeat(150)}|item_${"b".repeat(80)}`;
  const longTool = "mcp__server__" + "t".repeat(80);
  const state = new TaskState(root);
  await state.bind("/workspace", "session-long-ids");
  await state.started(longId, longTool);
  await state.finished(longId, false);
  await state.flush();
  const resumed = new TaskState(root);
  await resumed.bind("/workspace", "session-long-ids");
  const [operation] = resumed.snapshot().operations;
  expect(operation).toMatchObject({
    id: expect.any(String),
    tool: longTool.slice(0, 64),
    status: "succeeded",
  });
  expect(operation!.id).toHaveLength(64);
});

it("persists mutating tool operations immediately but coalesces read-only ones", async () => {
  const root = await mkdtemp(join(tmpdir(), "rook-task-durable-"));
  roots.push(root);
  const state = new TaskState(root);
  await state.bind("/workspace", "session-durable");
  await state.started("edit-1", "edit");
  const durable = new TaskState(root);
  await durable.bind("/workspace", "session-durable");
  expect(durable.snapshot().operations).toEqual([
    { id: "edit-1", tool: "edit", status: "interrupted" },
  ]);
  await state.started("read-1", "read");
  const beforeFlush = new TaskState(root);
  await beforeFlush.bind("/workspace", "session-durable");
  expect(beforeFlush.snapshot().operations.map((op) => op.id)).toEqual([
    "edit-1",
  ]);
  await state.flush();
  const afterFlush = new TaskState(root);
  await afterFlush.bind("/workspace", "session-durable");
  expect(afterFlush.snapshot().operations.map((op) => op.id)).toEqual([
    "edit-1",
    "read-1",
  ]);
});

it("keeps original goal and exact later prompts until explicit completion", async () => {
  const root = await mkdtemp(join(tmpdir(), "rook-task-prompts-"));
  roots.push(root);
  const state = new TaskState(root);
  await state.bind("/workspace", "session-prompts");
  await state.recordUserPrompt("Implement feature with constraint A");
  await state.recordUserPrompt("Continue, and preserve compatibility with B");
  expect(state.snapshot()).toMatchObject({
    goal: "Implement feature with constraint A",
    status: "active",
    userUpdates: [{ text: "Continue, and preserve compatibility with B" }],
  });
  await state.update({ status: "completed" });
  await state.recordUserPrompt("Start unrelated task C");
  expect(state.snapshot()).toMatchObject({
    goal: "Start unrelated task C",
    status: "active",
    userUpdates: [],
  });
});

it("marks truncated original prompts in durable handoffs", async () => {
  const root = await mkdtemp(join(tmpdir(), "rook-task-truncated-"));
  roots.push(root);
  const state = new TaskState(root);
  await state.bind("/workspace", "session-truncated");
  await state.recordUserPrompt("x".repeat(8001));
  expect(state.snapshot()).toMatchObject({
    goal: "x".repeat(8000),
    goalTruncated: true,
  });
});

it("recovers write queue after one failed persistence attempt", async () => {
  const root = await mkdtemp(join(tmpdir(), "rook-task-writes-"));
  roots.push(root);
  const directory = join(root, "tasks");
  await mkdir(directory);
  const state = new TaskState(directory);
  await state.bind("/workspace", "session-writes");
  await rm(directory, { recursive: true });
  await writeFile(directory, "not a directory");
  await expect(state.update({ goal: "First write fails" })).rejects.toThrow();
  await rm(directory);
  await mkdir(directory);
  await state.update({ goal: "Second write succeeds" });
  const resumed = new TaskState(directory);
  await resumed.bind("/workspace", "session-writes");
  expect(resumed.snapshot().goal).toBe("Second write succeeds");
});

it("rejects malformed saved task data instead of trusting it", async () => {
  const root = await mkdtemp(join(tmpdir(), "rook-task-invalid-"));
  roots.push(root);
  const state = new TaskState(root);
  const filename = `${createHash("sha256").update("/workspace\0invalid").digest("hex")}.json`;
  await mkdir(root, { recursive: true });
  await writeFile(
    join(root, filename),
    JSON.stringify({
      version: 2,
      goal: "bad",
      status: "active",
      userUpdates: [],
      constraints: [null],
      decisions: [],
      remaining: [],
      blockers: [],
      operations: [],
    }),
  );
  await expect(state.bind("/workspace", "invalid")).rejects.toThrow(
    "Invalid task state",
  );
});

it("migrates legacy task state while preserving unresolved operations", async () => {
  const root = await mkdtemp(join(tmpdir(), "rook-task-legacy-"));
  roots.push(root);
  const filename = `${createHash("sha256").update("/workspace\0legacy").digest("hex")}.json`;
  await writeFile(
    join(root, filename),
    JSON.stringify({
      version: 1,
      goal: "Continue old task",
      constraints: [],
      decisions: [],
      remaining: [],
      blockers: [],
      operations: [{ id: "maybe-ran", tool: "bash", status: "started" }],
    }),
  );
  const state = new TaskState(root);
  await state.bind("/workspace", "legacy");
  expect(state.snapshot()).toMatchObject({
    version: 3,
    revision: expect.any(Number),
    status: "active",
    goal: "Continue old task",
    operations: [{ id: "maybe-ran", status: "interrupted" }],
  });
});

it("restores the newest branch checkpoint when sidecar is missing", async () => {
  const root = await mkdtemp(join(tmpdir(), "rook-task-log-"));
  roots.push(root);
  const branch: unknown[] = [];
  const append = (sessionId: string, state: unknown) =>
    branch.push({
      type: "custom",
      customType: "rook_task_state",
      data: { sessionId, state },
    });
  const state = new TaskState(root);
  await state.bind("/workspace", "session-log", [], (snapshot) =>
    append("session-log", snapshot),
  );
  await state.recordUserPrompt("Preserve the original task requirement");
  await state.update({ constraints: ["Keep compatibility"] });
  const filename = `${createHash("sha256").update("/workspace\0session-log").digest("hex")}.json`;
  await rm(join(root, filename));

  const restored = new TaskState(root);
  await restored.bind("/workspace", "session-log", branch, (snapshot) =>
    append("session-log", snapshot),
  );
  expect(restored.snapshot()).toMatchObject({
    goal: "Preserve the original task requirement",
    constraints: ["Keep compatibility"],
  });
});

it("does not inherit task checkpoints across forked session IDs", async () => {
  const root = await mkdtemp(join(tmpdir(), "rook-task-fork-"));
  roots.push(root);
  const branch: unknown[] = [];
  const state = new TaskState(root);
  await state.bind("/workspace", "parent", [], (snapshot) => {
    branch.push({
      type: "custom",
      customType: "rook_task_state",
      data: { sessionId: "parent", state: snapshot },
    });
  });
  await state.recordUserPrompt("Parent task must not leak into fork");
  const fork = new TaskState(root);
  await fork.bind("/workspace", "fork", branch);
  expect(fork.snapshot().goal).toBe("");
});

it("injects task handoff only after resume or compaction, not on normal turns", async () => {
  const root = await mkdtemp(join(tmpdir(), "rook-task-ext-"));
  roots.push(root);
  const state = new TaskState(root);
  await state.bind("/workspace", "session-fresh");
  const handlers = new Map<string, (...args: any[]) => unknown>();
  const extension = createTaskStateExtension(state);
  if (typeof extension === "function")
    throw new Error("Expected inline extension");
  extension.factory({
    on: (event: string, handler: (...args: any[]) => unknown) => {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
  } as unknown as ExtensionAPI);

  await handlers.get("before_agent_start")?.({
    messageType: "user",
    prompt: "Fix small issue",
  });
  await handlers.get("tool_execution_start")?.({
    toolCallId: "t1",
    toolName: "read",
  });
  await handlers.get("tool_execution_end")?.({
    toolCallId: "t1",
    toolName: "read",
    isError: false,
  });
  expect(handlers.get("context")?.({ messages: [] })).toBeUndefined();

  handlers.get("session_compact")?.({});
  const compacted = handlers.get("context")?.({ messages: [] }) as {
    messages: Array<{ customType?: string }>;
  };
  expect(compacted.messages[0]?.customType).toBe("rook-task-handoff");

  handlers.get("agent_settled")?.({ aborted: false });
  expect(handlers.get("context")?.({ messages: [] })).toBeUndefined();

  const resumed = new TaskState(root);
  await resumed.bind("/workspace", "session-fresh");
  expect(resumed.needsHandoff()).toBe(true);
});
