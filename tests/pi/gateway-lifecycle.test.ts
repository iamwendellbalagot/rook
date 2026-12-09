import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRookAgentGateway } from "../../src/runtime/rook-agent-gateway.js";
import { RookSessionStore } from "../../src/runtime/session-store.js";
import { TASK_CHECKLIST_SESSION_ENTRY } from "../../src/pi/task-checklist.js";
import type { AgentEvent } from "../../src/pi/agent-gateway.js";

describe("gateway run lifecycle", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("manages sessions, resume, fork, and compaction events cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rook-lifecycle-"));
    tempDirs.push(dir);
    const sessionDir = join(dir, "sessions");

    // Seed a saved session with two user turns and a completed checklist
    const seeded = RookSessionStore.create(dir, sessionDir);
    const m1 = seeded.appendMessage({
      role: "user",
      content: "Initial request",
      timestamp: 1,
    });
    seeded.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "Initial reply" }],
      stopReason: "stop",
      timestamp: 2,
    });
    seeded.appendCustomEntry(TASK_CHECKLIST_SESSION_ENTRY, [
      { id: "1", title: "Step one", status: "completed" },
    ]);
    const m2 = seeded.appendMessage({
      role: "user",
      content: "Follow-up request",
      timestamp: 3,
    });
    const sessionPath = seeded.getSessionFile()!;

    const gateway = await createRookAgentGateway(dir, {
      sessionDir,
      mcpAccess: false,
    });
    try {
      const events: AgentEvent[] = [];
      gateway.subscribe((event) => events.push(event));

      const listed = await gateway.listSessions();
      expect(listed.some((s) => s.path === sessionPath)).toBe(true);

      await gateway.resumeSession(sessionPath);
      expect(gateway.currentSession().id).toBe(seeded.getSessionId());
      expect(gateway.sessionHistory()).toEqual([
        { role: "user", text: "Initial request" },
        { role: "assistant", text: "Initial reply" },
        { role: "user", text: "Follow-up request" },
      ]);

      const forks = gateway.listForkPoints();
      expect(forks.map((f) => f.entryId)).toEqual([m1, m2]);

      await gateway.fork(m2);
      expect(gateway.sessionHistory()).toEqual([
        { role: "user", text: "Initial request" },
        { role: "assistant", text: "Initial reply" },
      ]);

      const compactResult = await gateway.compact("Keep key decisions");
      expect(compactResult.tokensBefore).toBeGreaterThan(0);
      expect(
        events.some((e) => e.type === "compaction" && e.phase === "start"),
      ).toBe(true);
      expect(
        events.some((e) => e.type === "compaction" && e.phase === "end"),
      ).toBe(true);

      await gateway.newSession();
      expect(gateway.sessionHistory()).toEqual([]);
      expect(gateway.currentSession().id).not.toBe(seeded.getSessionId());
    } finally {
      await gateway.dispose();
    }
  });

  it("exposes no tools to single-shot gateways", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rook-single-shot-"));
    tempDirs.push(dir);
    const gateway = await createRookAgentGateway(dir, {
      sessionDir: join(dir, "sessions"),
      mcpAccess: false,
      ephemeralSession: true,
      readOnlyTools: [],
      singleShot: true,
    });
    try {
      expect(gateway.getActiveTools()).toEqual([]);
    } finally {
      await gateway.dispose();
    }
  });

  it("toggles mode and auto-approve cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rook-mode-"));
    tempDirs.push(dir);
    const gateway = await createRookAgentGateway(dir, {
      sessionDir: join(dir, "sessions"),
      mcpAccess: false,
    });
    try {
      expect(gateway.getAutoApprove?.()).toBe(false);
      gateway.setAutoApprove?.(true);
      expect(gateway.getAutoApprove?.()).toBe(true);

      gateway.setMode("build");
      expect(gateway.getActiveTools()).toContain("bash");
      gateway.setMode("plan");
      expect(gateway.getActiveTools()).not.toContain("bash");
    } finally {
      await gateway.dispose();
    }
  });
});
