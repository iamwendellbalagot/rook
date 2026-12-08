import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { AgentLoop } from "../../src/runtime/agent-loop.js";
import { ExtensionRunner } from "../../src/runtime/extension-runner.js";
import { Permissions } from "../../src/policy/permissions.js";
import {
  ToolPolicy,
  createToolPolicyExtension,
} from "../../src/policy/tool-policy.js";
import { RookSessionStore } from "../../src/runtime/session-store.js";
import {
  expandSkillCommand,
  loadSkillsFromDir,
} from "../../src/runtime/skills-loader.js";
import { defineTool } from "../../src/runtime/types.js";
import { shouldCompactAtThreshold } from "../../src/runtime/rook-agent-gateway.js";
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
  contextWindow: 100_000,
  maxTokens: 4096,
};

describe("Rook native runtime hardening", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    while (dirs.length) {
      await rm(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it("expands /skill-name and /skill:name commands with SKILL.md body", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rook-skill-expand-"));
    dirs.push(dir);
    const skillDir = join(dir, "audit-deps");
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, "SKILL.md"),
      "---\nname: audit-deps\ndescription: Check deps\n---\n# Steps\n1. Run audit.\n",
      "utf8",
    );

    const { skills } = loadSkillsFromDir({ dir, source: "rook-project" });

    const expanded = expandSkillCommand(
      "/audit-deps check package.json",
      skills,
    );
    expect(expanded.skillName).toBe("audit-deps");
    expect(expanded.expanded).toContain('<skill name="audit-deps"');
    expect(expanded.expanded).toContain("1. Run audit.");
    expect(expanded.expanded).toContain("check package.json");

    const prefixed = expandSkillCommand("/skill:audit-deps", skills);
    expect(prefixed.skillName).toBe("audit-deps");

    const unknown = expandSkillCommand("/unknown-cmd foo", skills);
    expect(unknown.skillName).toBeUndefined();
    expect(unknown.expanded).toBe("/unknown-cmd foo");
  });

  it("executes read-only tools concurrently while serializing mutating tools and preserving order", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rook-parallel-tools-"));
    dirs.push(dir);
    const session = RookSessionStore.inMemory(dir);
    const extensions = new ExtensionRunner();

    let activeReads = 0;
    let maxConcurrentReads = 0;
    const timeline: string[] = [];

    const readTool = defineTool({
      name: "read",
      label: "Read",
      description: "Mock concurrent read",
      parameters: Type.Object({ path: Type.String() }),
      execute: async (_id, params) => {
        activeReads++;
        maxConcurrentReads = Math.max(maxConcurrentReads, activeReads);
        timeline.push(`start:read:${params.path}`);
        await new Promise((r) => setTimeout(r, 25));
        activeReads--;
        timeline.push(`end:read:${params.path}`);
        return { content: [{ type: "text", text: `content:${params.path}` }] };
      },
    });

    const editTool = defineTool({
      name: "edit",
      label: "Edit",
      description: "Mock serial edit",
      parameters: Type.Object({ path: Type.String() }),
      execute: async (_id, params) => {
        expect(activeReads).toBe(0);
        timeline.push(`edit:${params.path}`);
        return { content: [{ type: "text", text: `edited:${params.path}` }] };
      },
    });

    const requests: LlmStreamRequest[] = [];
    let turn = 0;
    const adapter: RookLlmProviderAdapter = {
      async *stream(req): AsyncIterable<LlmStreamChunk> {
        requests.push(req);
        turn++;
        if (turn === 1) {
          const msg: AssistantMessage = {
            role: "assistant",
            content: [
              {
                type: "toolCall",
                id: "r1",
                name: "read",
                arguments: { path: "a.ts" },
              },
              {
                type: "toolCall",
                id: "r2",
                name: "read",
                arguments: { path: "b.ts" },
              },
              {
                type: "toolCall",
                id: "r3",
                name: "read",
                arguments: { path: "c.ts" },
              },
              {
                type: "toolCall",
                id: "e1",
                name: "edit",
                arguments: { path: "a.ts" },
              },
            ],
            stopReason: "toolUse",
            timestamp: Date.now(),
          };
          yield { type: "done", message: msg };
          return;
        }
        yield {
          type: "done",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "all done" }],
            stopReason: "stop",
            timestamp: Date.now(),
          },
        };
      },
      isContextOverflowError: () => false,
      isRetryableError: () => false,
    };

    const loop = new AgentLoop({
      cwd: dir,
      adapter,
      extensions,
      getSession: () => session,
      getModel: () => TEST_MODEL,
      getThinkingLevel: () => "off",
      getBaseSystemPrompt: () => "Base",
      getActiveTools: () => [readTool, editTool],
      getSkills: () => [{ name: "audit-deps" }],
      onEvent: () => {},
    });

    await loop.runPrompt("Inspect and edit");

    // Reads overlapped concurrently, and edit ran strictly after reads finished
    expect(maxConcurrentReads).toBeGreaterThanOrEqual(2);
    expect(timeline.at(-1)).toBe("edit:a.ts");

    // Cache retention & toolResult message ordering preserved
    expect(requests[0]?.cacheRetention).toBe("short");
    const toolResultIds = requests[1]?.messages
      .filter((m) => m.role === "toolResult")
      .map((m) => (m as { toolCallId: string }).toolCallId);
    expect(toolResultIds).toEqual(["r1", "r2", "r3", "e1"]);
  });

  it("rejects invalid TypeBox arguments cleanly without invoking tool.execute", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rook-typebox-val-"));
    dirs.push(dir);
    const session = RookSessionStore.inMemory(dir);
    const extensions = new ExtensionRunner();
    let executed = false;

    const readTool = defineTool({
      name: "read",
      label: "Read",
      description: "Strict read",
      parameters: Type.Object({
        path: Type.String(),
        offset: Type.Optional(Type.Integer({ minimum: 1 })),
      }),
      execute: async () => {
        executed = true;
        return { content: [{ type: "text", text: "ok" }] };
      },
    });

    let sawValidationError = false;
    let turn = 0;
    const adapter: RookLlmProviderAdapter = {
      async *stream(req): AsyncIterable<LlmStreamChunk> {
        turn++;
        if (turn === 1) {
          yield {
            type: "done",
            message: {
              role: "assistant",
              content: [
                {
                  type: "toolCall",
                  id: "bad-1",
                  name: "read",
                  arguments: { path: "a.ts", offset: "not-a-number" },
                },
              ],
              stopReason: "toolUse",
              timestamp: Date.now(),
            },
          };
          return;
        }
        sawValidationError = req.messages.some(
          (m) =>
            m.role === "toolResult" &&
            m.isError &&
            m.content.some(
              (p) =>
                p.type === "text" &&
                p.text.includes("Invalid arguments for 'read'"),
            ),
        );
        yield {
          type: "done",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "recovered" }],
            stopReason: "stop",
            timestamp: Date.now(),
          },
        };
      },
      isContextOverflowError: () => false,
      isRetryableError: () => false,
    };

    const loop = new AgentLoop({
      cwd: dir,
      adapter,
      extensions,
      getSession: () => session,
      getModel: () => TEST_MODEL,
      getThinkingLevel: () => "off",
      getBaseSystemPrompt: () => "Base",
      getActiveTools: () => [readTool],
      onEvent: () => {},
    });

    await loop.runPrompt("Read a.ts");
    expect(executed).toBe(false);
    expect(sawValidationError).toBe(true);
  });

  it("does not leave a mutation lock when a policy-allowed edit fails argument validation", async () => {
    const dir = await realpath(
      await mkdtemp(join(tmpdir(), "rook-lock-release-")),
    );
    dirs.push(dir);
    await writeFile(join(dir, "a.ts"), "export const a = 1;\n", "utf8");
    const session = RookSessionStore.inMemory(dir);
    const policy = new ToolPolicy(dir, Permissions.configured(dir));
    policy.setMode("build");
    policy.setAutoApprove(true);
    const extensions = new ExtensionRunner();
    extensions.register(createToolPolicyExtension(policy));
    let executed = false;

    const editTool = defineTool({
      name: "edit",
      label: "Edit",
      description: "Strict edit",
      parameters: Type.Object({
        path: Type.String(),
        oldText: Type.String(),
      }),
      execute: async () => {
        executed = true;
        return { content: [{ type: "text", text: "ok" }] };
      },
    });

    let turn = 0;
    const adapter: RookLlmProviderAdapter = {
      async *stream(): AsyncIterable<LlmStreamChunk> {
        turn++;
        yield {
          type: "done",
          message: {
            role: "assistant",
            content:
              turn === 1
                ? [
                    {
                      type: "toolCall",
                      id: "bad-edit",
                      name: "edit",
                      arguments: { path: "a.ts", oldText: 5 },
                    },
                  ]
                : [{ type: "text", text: "done" }],
            stopReason: turn === 1 ? "toolUse" : "stop",
            timestamp: Date.now(),
          },
        };
      },
      isContextOverflowError: () => false,
      isRetryableError: () => false,
    };

    const loop = new AgentLoop({
      cwd: dir,
      adapter,
      extensions,
      getSession: () => session,
      getModel: () => TEST_MODEL,
      getThinkingLevel: () => "off",
      getBaseSystemPrompt: () => "Base",
      getActiveTools: () => [editTool],
      onEvent: () => {},
    });

    await loop.runPrompt("Edit a.ts");
    expect(executed).toBe(false);
    expect(policy.hasActiveWork).toBe(false);
  });

  it("triggers proactive threshold compaction before turns when >= 80% of contextWindow, capped at 110K tokens", async () => {
    expect(shouldCompactAtThreshold(80_000, 100_000)).toBe(true);
    expect(shouldCompactAtThreshold(79_999, 100_000)).toBe(false);
    expect(shouldCompactAtThreshold(9_000, 10_000)).toBe(false);
    expect(shouldCompactAtThreshold(110_000, 1_000_000)).toBe(true);
    expect(shouldCompactAtThreshold(109_999, 1_000_000)).toBe(false);

    const dir = await mkdtemp(join(tmpdir(), "rook-threshold-compact-"));
    dirs.push(dir);
    const session = RookSessionStore.inMemory(dir);
    const extensions = new ExtensionRunner();
    const events: AgentEvent[] = [];

    let compactedCount = 0;
    const adapter: RookLlmProviderAdapter = {
      async *stream(): AsyncIterable<LlmStreamChunk> {
        yield {
          type: "done",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "ok" }],
            stopReason: "stop",
            timestamp: Date.now(),
          },
        };
      },
      isContextOverflowError: () => false,
      isRetryableError: () => false,
    };

    const loop = new AgentLoop({
      cwd: dir,
      adapter,
      extensions,
      getSession: () => session,
      getModel: () => TEST_MODEL,
      getThinkingLevel: () => "off",
      getBaseSystemPrompt: () => "Base",
      getActiveTools: () => [],
      onEvent: (ev) => events.push(ev),
      shouldCompactBeforeTurn: async () => {
        compactedCount++;
        events.push({
          type: "compaction",
          phase: "start",
          reason: "threshold",
        });
        events.push({ type: "compaction", phase: "end", reason: "threshold" });
        return true;
      },
    });

    await loop.runPrompt("Next turn");
    expect(compactedCount).toBe(1);
    expect(events).toContainEqual({
      type: "compaction",
      phase: "start",
      reason: "threshold",
    });
  });
});
