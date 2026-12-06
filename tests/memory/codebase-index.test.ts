import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RookStore } from "../../src/db/store.js";
import { syncCodebaseIndex } from "../../src/memory/codebase-index.js";
import {
  captureWorkspaceSnapshot,
  resolveWorkspace,
} from "../../src/repo/workspace.js";

const tempDirs: string[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("CodebaseIndex", () => {
  it("indexes symbols, importers, sibling tests, and git co-changes incrementally", async () => {
    const temp = await mkdtemp(join(tmpdir(), "rook-idx-"));
    tempDirs.push(temp);
    const root = join(temp, "repo");
    await mkdir(join(root, "src/core"), { recursive: true });
    await mkdir(join(root, "src-tauri/src"), { recursive: true });
    await mkdir(join(root, "tests/core"), { recursive: true });

    git(temp, "init", root);
    git(root, "config", "user.name", "Test");
    git(root, "config", "user.email", "test@example.com");

    await writeFile(
      join(root, "src/core/hub.ts"),
      "export function computeDigest(x: string) { return x; }\n",
    );
    await writeFile(
      join(root, "src/core/consumer.ts"),
      "import { computeDigest } from './hub';\nexport const v = computeDigest('a');\n",
    );
    await writeFile(
      join(root, "tests/core/hub.test.ts"),
      "import { computeDigest } from '../../src/core/hub';\n",
    );
    await writeFile(
      join(root, "src-tauri/src/lib.rs"),
      "pub fn register_cmds() {}\n",
    );
    git(root, "add", ".");
    git(root, "commit", "-m", "commit 1");

    // Create co-change history between src/core/hub.ts and src-tauri/src/lib.rs (count >= 2)
    for (let i = 1; i <= 2; i += 1) {
      await writeFile(
        join(root, "src/core/hub.ts"),
        `export function computeDigest(x: string) { return x + '${i}'; }\n`,
      );
      await writeFile(
        join(root, "src-tauri/src/lib.rs"),
        `pub fn register_cmds() {} // v${i}\n`,
      );
      git(root, "add", "src/core/hub.ts", "src-tauri/src/lib.rs");
      git(root, "commit", "-m", `co-change ${i}`);
    }

    const store = await RookStore.open(join(temp, "state.sqlite"));
    const workspace = await resolveWorkspace(root);
    store.saveWorkspace(workspace.repository, workspace.snapshot);

    const index = await syncCodebaseIndex(
      store,
      workspace.repository,
      workspace.snapshot,
    );
    const rels = index.getFileRelationships("src/core/hub.ts");
    expect(rels).toBeDefined();
    expect(rels?.symbols).toContain("computeDigest");
    expect(rels?.importers).toContain("src/core/consumer.ts");
    expect(rels?.siblingTest).toBe("tests/core/hub.test.ts");
    expect(rels?.coChanges.some((c) => c.path === "src-tauri/src/lib.rs")).toBe(
      true,
    );

    const mapQuery = index.queryMap({ query: "computeDigest" });
    expect(mapQuery.items[0]?.path).toBe("src/core/hub.ts");
    expect(mapQuery.items[0]?.importedBy).toBe(2);

    // Incrementally remove a file and ensure index cleans it up
    await rm(join(root, "src/core/consumer.ts"));
    await utimes(join(root, "src/core/hub.ts"), new Date(), new Date());
    const snap2 = await captureWorkspaceSnapshot(workspace.repository);
    const index2 = await syncCodebaseIndex(store, workspace.repository, snap2);
    expect(index2.getFileRelationships("src/core/consumer.ts")).toBeUndefined();
    expect(
      index2.getFileRelationships("src/core/hub.ts")?.importers,
    ).not.toContain("src/core/consumer.ts");

    store.close();
  });
});
