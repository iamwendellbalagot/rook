import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { MemoryEntry } from "../../src/db/store.js";
import { CodebaseIndex } from "../../src/memory/codebase-index.js";
import { buildWorkspaceOrientation } from "../../src/memory/orientation.js";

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
});
