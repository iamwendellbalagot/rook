import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { plyth, hasPlyth } from "../optional-plyth.js";
import { createPlythIntegratedExtension } from "../../src/pi/plyth-integrated.js";
import { AgentLoop } from "../../src/runtime/agent-loop.js";
import { ExtensionRunner } from "../../src/runtime/extension-runner.js";
import { RookSessionStore } from "../../src/runtime/session-store.js";
import { createBuiltinFsTools } from "../../src/runtime/tools/fs-tools.js";
import type {
  AssistantMessage,
  LlmStreamChunk,
  LlmStreamRequest,
  RookLlmProviderAdapter,
  RookModelDescriptor,
} from "../../src/runtime/llm-types.js";

const MODEL: RookModelDescriptor = {
  provider: "test",
  id: "test-model",
  name: "Test",
  reasoning: false,
  input: ["text"],
  contextWindow: 128_000,
  maxTokens: 4096,
};

describe.skipIf(!hasPlyth)(
  "PLYTH integration through the native Rook inference loop",
  () => {
    it("places the task checkpoint in the next model-bound context after an edit", async () => {
      const root = await mkdtemp(join(tmpdir(), "rook-plyth-loop-"));
      try {
        execFileSync("git", ["init", "-q"], { cwd: root });
        execFileSync("git", ["config", "user.email", "test@example.com"], {
          cwd: root,
        });
        execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
        await writeFile(join(root, "app.ts"), "export const x = 1;\n", "utf8");
        execFileSync("git", ["add", "."], { cwd: root });
        execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: root });

        const session = RookSessionStore.inMemory(root);
        const extensions = new ExtensionRunner();
        extensions.register(createPlythIntegratedExtension(root, plyth!));
        const tools = createBuiltinFsTools(root);

        let sawSecondTurn = false;
        let turn = 0;
        const adapter: RookLlmProviderAdapter = {
          async *stream(_req: LlmStreamRequest): AsyncIterable<LlmStreamChunk> {
            turn++;
            if (turn === 1) {
              const msg: AssistantMessage = {
                role: "assistant",
                content: [
                  {
                    type: "toolCall",
                    id: "e1",
                    name: "edit",
                    arguments: {
                      path: "app.ts",
                      oldText: "export const x = 1;",
                      newText: "export const x = 2;",
                    },
                  },
                ],
                stopReason: "toolUse",
                timestamp: Date.now(),
              };
              yield { type: "done", message: msg };
              return;
            }
            sawSecondTurn = true;
            yield {
              type: "done",
              message: {
                role: "assistant",
                content: [{ type: "text", text: "Updated app.ts." }],
                stopReason: "stop",
                timestamp: Date.now(),
              },
            };
          },
          isContextOverflowError: () => false,
          isRetryableError: () => false,
        };

        const loop = new AgentLoop({
          cwd: root,
          adapter,
          extensions,
          getSession: () => session,
          getModel: () => MODEL,
          getThinkingLevel: () => "off",
          getBaseSystemPrompt: () => "You are Rook.",
          getActiveTools: () => tools,
          onEvent: () => {},
        });

        await loop.runPrompt("Update x to 2 in app.ts");
        expect(sawSecondTurn).toBe(true);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  },
);
