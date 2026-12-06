import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiAiRuntimeAdapter } from "../../src/runtime/pi-ai-adapter.js";
import {
  loadWorkspaceModelProviders,
  WorkspaceModelConfiguration,
  workspaceEndpointFingerprint,
} from "../../src/pi/workspace-models.js";

describe("workspace model providers", () => {
  let directory: string | undefined;

  afterEach(async () => {
    if (directory) await rm(directory, { recursive: true, force: true });
    directory = undefined;
  });

  it("registers workspace models alongside the catalog and refreshes changes", async () => {
    directory = await mkdtemp(join(tmpdir(), "rook-workspace-models-"));
    const configPath = join(directory, "models.json");
    await writeFile(
      configPath,
      JSON.stringify({
        providers: {
          RONE_Models: {
            name: "RONE Models",
            baseUrl: "https://api.example.com/v1",
            api: "openai-completions",
            apiKey: "$ROOK_TEST_API_KEY",
            models: [
              {
                id: "gpt-6-luna",
                name: "GPT-6 Luna AWS",
                api: "openai-completions",
                baseUrl: "https://api.example.com/v1",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 128000,
                maxTokens: 16384,
              },
            ],
          },
        },
      }),
      "utf8",
    );

    const runtime = new PiAiRuntimeAdapter({
      agentDir: join(directory, "agent"),
    });
    const configuration = new WorkspaceModelConfiguration(runtime);
    await configuration.refresh(directory);

    expect(runtime.getModel("RONE_Models", "gpt-6-luna")).toMatchObject({
      id: "gpt-6-luna",
      name: "GPT-6 Luna AWS",
      contextWindow: 128000,
      maxTokens: 16384,
      input: ["text"],
      reasoning: false,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      baseUrl: "https://api.example.com/v1",
      api: "openai-completions",
    });
    expect(runtime.getModels().length).toBeGreaterThan(1);

    // Unregisters removed providers on refresh
    await writeFile(configPath, JSON.stringify({ providers: {} }), "utf8");
    await configuration.refresh(directory);
    expect(runtime.getModel("RONE_Models", "gpt-6-luna")).toBeUndefined();
  });

  it("loads workspace providers and computes endpoint fingerprints", async () => {
    directory = await mkdtemp(join(tmpdir(), "rook-workspace-models-"));
    await writeFile(
      join(directory, "models.json"),
      JSON.stringify({
        providers: {
          local: {
            baseUrl: "http://127.0.0.1:8080/v1",
            api: "openai-completions",
            models: [
              {
                id: "local-1",
                name: "Local 1",
                api: "openai-completions",
                baseUrl: "http://127.0.0.1:8080/v1",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 32000,
                maxTokens: 4096,
              },
            ],
          },
        },
      }),
      "utf8",
    );
    const providers = await loadWorkspaceModelProviders(directory);
    expect(Object.keys(providers)).toEqual(["local"]);
    expect(
      workspaceEndpointFingerprint({ baseUrl: "http://127.0.0.1:8080/v1" }),
    ).toMatch(/^[a-f0-9]{12,64}$/);
  });
});
