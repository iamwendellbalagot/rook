import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { RookSessionStore } from "../../src/runtime/session-store.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

it("reuses cached session summaries and refreshes them when the transcript grows", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rook-session-list-"));
  roots.push(dir);
  const store = RookSessionStore.create(dir, dir);
  store.appendMessage({ role: "user", content: "first ask", timestamp: 1 });

  let [info] = RookSessionStore.listSessions(dir, dir);
  expect(info).toMatchObject({
    firstMessage: "first ask",
    messageCount: 1,
    id: store.getSessionId(),
  });

  const cached = RookSessionStore.listSessions(dir, dir);
  expect(cached[0]).toMatchObject({ messageCount: 1 });

  store.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "done" }],
    stopReason: "stop",
    timestamp: 2,
  });
  [info] = RookSessionStore.listSessions(dir, dir);
  expect(info?.messageCount).toBe(2);
});
