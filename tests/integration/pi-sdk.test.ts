import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRookAgentGateway } from "../../src/runtime/rook-agent-gateway.js";
import { RookSessionStore } from "../../src/runtime/session-store.js";
import { AgentLoop } from "../../src/runtime/agent-loop.js";
import { ExtensionRunner } from "../../src/runtime/extension-runner.js";
import { createBuiltinFsTools } from "../../src/runtime/tools/fs-tools.js";
import type {
  AssistantMessage,
  LlmStreamChunk,
  LlmStreamRequest,
  RookLlmProviderAdapter,
  RookModelDescriptor,
} from "../../src/runtime/llm-types.js";
import type { AgentEvent } from "../../src/pi/agent-gateway.js";

const TEST_MODEL: RookModelDescriptor = {
  provider: "test",
  id: "test-model",
  name: "Test Model",
  reasoning: false,
  input: ["text"],
  contextWindow: 128_000,
  maxTokens: 4096,
};

function makeFakeAdapter(
  turns: Array<(req: LlmStreamRequest) => LlmStreamChunk[]>,
): RookLlmProviderAdapter {
  let index = 0;
  return {
    async *stream(request: LlmStreamRequest): AsyncIterable<LlmStreamChunk> {
      const fn = turns[index++];
      if (!fn) {
        yield {
          type: "done",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "done" }],
            stopReason: "stop",
            timestamp: Date.now(),
          },
        };
        return;
      }
      for (const chunk of fn(request)) yield chunk;
    },
    isContextOverflowError: () => false,
    isRetryableError: () => false,
  };
}

describe("Native Rook runtime integration", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("creates and disposes a RookAgentGateway with mode-aware tools and no codemode", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rook-runtime-"));
    tempDirs.push(dir);
    const gateway = await createRookAgentGateway(dir, {
      sessionDir: join(dir, "sessions"),
      mcpAccess: false,
    });
    try {
      expect(gateway.getActiveTools()).toContain("read");
      expect(gateway.getActiveTools()).toContain("rook_inspect");
      expect(gateway.getActiveTools()).not.toContain("bash");
      expect(gateway.getActiveTools()).not.toContain("codemode");

      gateway.setMode("build");
      expect(gateway.getActiveTools()).toContain("bash");
      expect(gateway.getActiveTools()).toContain("edit");
      expect(gateway.getActiveTools()).not.toContain("codemode");
    } finally {
      await gateway.dispose();
    }
  });

  it("resumes legacy Pi JSONL session files and supports fork + compaction", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rook-pi-compat-"));
    tempDirs.push(dir);
    const sessionFile = join(dir, "legacy-pi.jsonl");
    await writeFile(
      sessionFile,
      [
        JSON.stringify({
          type: "session",
          version: 3,
          id: "legacy-123",
          timestamp: "2026-11-20T00:00:00.000Z",
          cwd: dir,
        }),
        JSON.stringify({
          type: "message",
          id: "m1",
          parentId: null,
          timestamp: "2026-11-20T00:00:01.000Z",
          message: { role: "user", content: "First question", timestamp: 1 },
        }),
        JSON.stringify({
          type: "message",
          id: "m2",
          parentId: "m1",
          timestamp: "2026-11-20T00:00:02.000Z",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "First answer" }],
            stopReason: "stop",
            timestamp: 2,
          },
        }),
        JSON.stringify({
          type: "message",
          id: "m3",
          parentId: "m2",
          timestamp: "2026-11-20T00:00:03.000Z",
          message: { role: "user", content: "Second question", timestamp: 3 },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const store = RookSessionStore.open(sessionFile, dir);
    expect(store.getSessionId()).toBe("legacy-123");
    expect(store.getVisibleMessages()).toEqual([
      { role: "user", text: "First question" },
      { role: "assistant", text: "First answer" },
      { role: "user", text: "Second question" },
    ]);

    const forks = store.getForkPoints();
    expect(forks.map((f) => f.entryId)).toEqual(["m1", "m3"]);

    store.forkBefore("m3");
    expect(store.getVisibleMessages()).toEqual([
      { role: "user", text: "First question" },
      { role: "assistant", text: "First answer" },
    ]);

    store.appendCompaction("Summary of first turn", { tokensBefore: 500 });
    const ctxMessages = store.buildContextMessages();
    expect(ctxMessages[0]).toMatchObject({
      role: "custom",
      customType: "rook-compaction-summary",
    });
  });

  it("executes native fs tools through AgentLoop and streams events", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rook-loop-"));
    tempDirs.push(dir);
    await writeFile(join(dir, "hello.txt"), "hello world\n", "utf8");

    const session = RookSessionStore.inMemory(dir);
    const extensions = new ExtensionRunner();
    const tools = createBuiltinFsTools(dir);
    const events: AgentEvent[] = [];

    const adapter = makeFakeAdapter([
      () => {
        const msg: AssistantMessage = {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "tc-1",
              name: "read",
              arguments: { path: "hello.txt" },
            },
          ],
          stopReason: "toolUse",
          usage: { input: 50, output: 10 },
          timestamp: Date.now(),
        };
        return [{ type: "start" }, { type: "done", message: msg }];
      },
      (req) => {
        const sawToolResult = req.messages.some(
          (m) =>
            m.role === "toolResult" &&
            m.content.some(
              (p) => p.type === "text" && p.text.includes("hello world"),
            ),
        );
        const text = sawToolResult ? "Read hello world!" : "Missing file";
        const msg: AssistantMessage = {
          role: "assistant",
          content: [{ type: "text", text }],
          stopReason: "stop",
          usage: { input: 80, output: 12 },
          timestamp: Date.now(),
        };
        return [
          { type: "start" },
          { type: "text_delta", delta: text },
          { type: "done", message: msg },
        ];
      },
    ]);

    const loop = new AgentLoop({
      cwd: dir,
      adapter,
      extensions,
      getSession: () => session,
      getModel: () => TEST_MODEL,
      getThinkingLevel: () => "off",
      getBaseSystemPrompt: () => "You are Rook.",
      getActiveTools: () => tools,
      onEvent: (ev) => events.push(ev),
    });

    await loop.runPrompt("Read hello.txt");

    expect(
      events.some((e) => e.type === "tool_started" && e.name === "read"),
    ).toBe(true);
    expect(
      events.some(
        (e) =>
          e.type === "tool_finished" && e.id === "tc-1" && e.status === "ok",
      ),
    ).toBe(true);
    expect(
      events.some(
        (e) => e.type === "message_complete" && e.text === "Read hello world!",
      ),
    ).toBe(true);
    expect(events.at(-1)).toMatchObject({
      type: "run_settled",
      aborted: false,
    });
  });

  it("discovers Rook-scoped skills via native skills-loader", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rook-skills-"));
    tempDirs.push(dir);
    const skillDir = join(dir, ".rook", "skills", "demo-skill");
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, "SKILL.md"),
      "---\nname: demo-skill\ndescription: Demo skill description\n---\n# Body\n",
      "utf8",
    );

    const gateway = await createRookAgentGateway(dir, {
      sessionDir: join(dir, "sessions"),
      mcpAccess: false,
    });
    try {
      const skills = gateway.listSkills();
      expect(skills.some((s) => s.name === "demo-skill")).toBe(true);
      expect(gateway.isResourceCommand("/demo-skill")).toBe(true);
      expect(gateway.isResourceCommand("/unknown-skill")).toBe(false);
    } finally {
      await gateway.dispose();
    }
  });
});
