import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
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
