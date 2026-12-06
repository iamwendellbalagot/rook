import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { MemoryEntry } from "../../src/db/store.js";
import type { ExtensionAPI, ToolResultEvent } from "../../src/runtime/types.js";
import { CodebaseIndex } from "../../src/memory/codebase-index.js";
import {
  buildWorkspaceOrientation,
  loadCachedWorkspaceMemoryRuntime,
} from "../../src/memory/orientation.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("buildWorkspaceOrientation", () => {
  it("stays under 1,200 chars while summarizing hubs, scripts, guardrails, and pinned rules", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rook-orient-"));
    tempDirs.push(dir);
    await mkdir(join(dir, "src"), { recursive: true });
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({
        name: "app",
        scripts: { dev: "vite", test: "vitest", build: "tsc && vite build" },
      }),
    );
    await writeFile(join(dir, "Cargo.toml"), "[package]\nname='app'\n");

    const index = new CodebaseIndex([
      {
        repoId: "r1",
        path: "src/core/store.ts",
        mtimeMs: 1,
        sizeBytes: 100,
        symbols: ["RookStore", "applyMigrations", "openDb", "saveWorkspace"],
        imports: [],
        isTest: false,
        updatedAt: "2026-12-07T00:00:00.000Z",
      },
      {
        repoId: "r1",
        path: "src/core/app.ts",
        mtimeMs: 1,
        sizeBytes: 100,
        symbols: ["runApp"],
        imports: ["src/core/store.ts"],
        isTest: false,
        updatedAt: "2026-12-07T00:00:00.000Z",
      },
    ]);

    const pinned: MemoryEntry[] = Array.from({ length: 5 }, (_, i) => ({
      id: `m-${i}`,
      repoId: "r1",
      kind: "convention",
      title: `Pinned rule ${i}`,
      body: `Detail ${i}`,
      status: "verified",
      confidence: 1,
      sourceClass: "user_explicit",
      createdAt: "2026-12-07T00:00:00.000Z",
      updatedAt: "2026-12-07T00:00:00.000Z",
      pinned: true,
      evidence: [],
    }));

    const start = performance.now();
    const orientation = await buildWorkspaceOrientation({
      cwd: dir,
      index,
      pinnedMemories: pinned,
      hostAnnotations: [
        {
          targetKind: "module",
          targetKey: "src-tauri",
          summary: "Keep commands registered in lib.rs.",
        },
      ],
    });
    const elapsedMs = performance.now() - start;

    expect(orientation.length).toBeGreaterThan(80);
    expect(orientation.length).toBeLessThanOrEqual(1_200);
    expect(orientation).toContain("<workspace_orientation>");
    expect(orientation).toContain("src/core/store.ts");
    expect(orientation).toContain("package.json: dev, test, build");
    expect(orientation).toContain("Cargo.toml");
    expect(orientation).toContain(
      "[src-tauri] Keep commands registered in lib.rs.",
    );
    expect(orientation).toContain("Pinned rule 2");
    expect(orientation).not.toContain("Pinned rule 3");
    expect(elapsedMs).toBeLessThan(100);
  });

  it("loadCachedWorkspaceMemoryRuntime serves hostContext without creating state.sqlite on unindexed repos", async () => {
    const root = await mkdtemp(join(tmpdir(), "rook-ephem-"));
    const rookHome = await mkdtemp(join(tmpdir(), "rook-home-empty-"));
    tempDirs.push(root, rookHome);
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ name: "fast", scripts: { test: "vitest" } }),
    );
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src/index.ts"), "export const v = 1;\n");

    const prev = process.env.ROOK_HOME;
    process.env.ROOK_HOME = rookHome;
    try {
      const start = performance.now();
      const rt = await loadCachedWorkspaceMemoryRuntime({
        cwd: root,
        hostContext: {
          annotations: [
            {
              targetKind: "file",
              targetKey: "src/index.ts",
              summary: "Main entrypoint",
            },
          ],
          pinnedLinks: [],
        },
      });
      const elapsed = performance.now() - start;

      expect(rt.store).toBeUndefined();
      expect(rt.workspaceOrientation).toContain("package.json: test");
      expect(elapsed).toBeLessThan(50);

      let toolResultHandler: ((ev: unknown) => unknown) | undefined;
      const ext = rt.createScopedExtension();
      if (typeof ext !== "function") {
        ext.factory({
          on: (name: string, cb: (ev: unknown) => unknown) => {
            if (name === "tool_result") toolResultHandler = cb;
          },
        } as unknown as ExtensionAPI);
      }
      const res = (await toolResultHandler?.({
        type: "tool_result",
        toolCallId: "t1",
        toolName: "read",
        input: { path: "src/index.ts" },
        content: [{ type: "text", text: "export const v = 1;" }],
        isError: false,
      } satisfies ToolResultEvent)) as { content: Array<{ text: string }> };
      expect(res.content[1]?.text).toContain("Guardrail: Main entrypoint");
    } finally {
      if (prev === undefined) delete process.env.ROOK_HOME;
      else process.env.ROOK_HOME = prev;
    }
  });
});
