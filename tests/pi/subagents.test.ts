import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BUILTIN_SUBAGENT_PROFILES,
  buildSubagentPrompt,
  formatSubagentToolDescription,
  loadSubagentProfiles,
} from "../../src/pi/subagents.js";

describe("configurable subagents", () => {
  let root: string | undefined;

  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
    root = undefined;
  });

  it("loads built-in read-only profiles by default and merges project overrides", async () => {
    root = await mkdtemp(join(tmpdir(), "rook-subagents-"));
    const builtins = await loadSubagentProfiles(root);
    expect(builtins.map((p) => p.name)).toEqual([
      "explorer",
      "reviewer",
      "verifier",
    ]);
    expect(builtins.every((p) => p.source === "builtin")).toBe(true);
    expect(formatSubagentToolDescription(builtins)).toContain("explorer");

    await mkdir(join(root, ".rook"));
    await writeFile(
      join(root, ".rook", "agents.json"),
      JSON.stringify({
        agents: [
          {
            name: "api-reviewer",
            description: "Review API changes",
            instructions: "Focus on contract compatibility.",
          },
          {
            name: "explorer",
            description: "Custom explorer",
            instructions: "Explore custom dirs.",
            tools: ["read", "rook_search"],
          },
        ],
      }),
    );

    const profiles = await loadSubagentProfiles(root);
    const customApi = profiles.find((p) => p.name === "api-reviewer");
    const overriddenExplorer = profiles.find((p) => p.name === "explorer");
    expect(customApi?.source).toBe("project");
    expect(customApi?.tools).toEqual([
      "read",
      "find",
      "ls",
      "rook_inspect",
      "rook_search",
      "rook_map",
      "rook_code",
    ]);
    expect(overriddenExplorer?.source).toBe("project");
    expect(overriddenExplorer?.tools).toEqual(["read", "rook_search"]);
    expect(profiles.filter((p) => p.name === "explorer")).toHaveLength(1);
    expect(profiles.map((p) => p.name)).toEqual([
      "api-reviewer",
      "explorer",
      "reviewer",
      "verifier",
    ]);

    const prompt = buildSubagentPrompt(customApi!, "Review this change");
    expect(prompt).toContain("Do not edit files, run shell commands");
    expect(prompt).toContain("Focus on contract compatibility.");
    expect(prompt).toContain("<user_task>\nReview this change");

    await writeFile(
      join(root, ".rook", "agents.json"),
      JSON.stringify({
        includeBuiltins: false,
        agents: [
          {
            name: "only-custom",
            description: "Only custom",
            instructions: "Stay focused.",
          },
        ],
      }),
    );
    const customOnly = await loadSubagentProfiles(root);
    expect(customOnly.map((p) => p.name)).toEqual(["only-custom"]);
    expect(BUILTIN_SUBAGENT_PROFILES).toHaveLength(3);
  });

  it("rejects unknown or mutating tools", async () => {
    root = await mkdtemp(join(tmpdir(), "rook-subagents-"));
    await mkdir(join(root, ".rook"));
    await writeFile(
      join(root, ".rook", "agents.json"),
      JSON.stringify({
        agents: [
          {
            name: "writer",
            description: "Try a write-capable agent",
            instructions: "Write changes.",
            tools: ["read", "write"],
          },
        ],
      }),
    );
    await expect(loadSubagentProfiles(root)).rejects.toThrow(
      "unsupported or duplicate tools",
    );
  });
});
