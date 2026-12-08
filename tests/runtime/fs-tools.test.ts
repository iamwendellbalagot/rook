import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileReadTracker } from "../../src/runtime/tools/file-state.js";
import { createBuiltinFsTools } from "../../src/runtime/tools/fs-tools.js";

describe("Native Rook fs-tools v2", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    while (dirs.length) {
      await rm(dirs.pop()!, { recursive: true, force: true });
    }
  });

  function toolsMap(cwd: string, fileTracker = new FileReadTracker()) {
    const tools = createBuiltinFsTools(cwd, { fileTracker });
    return {
      fileTracker,
      read: tools.find((t) => t.name === "read")!,
      edit: tools.find((t) => t.name === "edit")!,
      write: tools.find((t) => t.name === "write")!,
      find: tools.find((t) => t.name === "find")!,
      ls: tools.find((t) => t.name === "ls")!,
    };
  }

  it("prefixes read output with 1-based line numbers and caps oversized lines", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rook-fs-read-"));
    dirs.push(dir);
    const longLine = "x".repeat(2500);
    await writeFile(
      join(dir, "sample.txt"),
      `alpha\n${longLine}\ngamma\n`,
      "utf8",
    );

    const { read } = toolsMap(dir);
    const res = await read.execute("r1", { path: "sample.txt" });
    const text = (res.content[0] as { text: string }).text;

    expect(text).toContain("1: alpha\n");
    expect(text).toContain(
      "2: " + "x".repeat(2000) + "… [line truncated, 2500 chars total]",
    );
    expect(text).toContain("3: gamma");
  });

  it("applies multi-hunk edits atomically and rolls back if any hunk fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rook-fs-multi-"));
    dirs.push(dir);
    const filePath = join(dir, "app.ts");
    const initial = "const a = 1;\nconst b = 2;\nconst c = 3;\n";
    await writeFile(filePath, initial, "utf8");

    const { read, edit } = toolsMap(dir);
    await read.execute("r1", { path: "app.ts" });

    // Second hunk fails -> first hunk must NOT be written to disk
    await expect(
      edit.execute("e1", {
        path: "app.ts",
        edits: [
          { oldText: "const a = 1;", newText: "const a = 10;" },
          { oldText: "const missing = 99;", newText: "const missing = 100;" },
        ],
      }),
    ).rejects.toThrow(/Could not find oldText/);
    expect(await readFile(filePath, "utf8")).toBe(initial);

    // Valid multi-hunk succeeds in one call
    const ok = await edit.execute("e2", {
      path: "app.ts",
      edits: [
        { oldText: "const a = 1;", newText: "const a = 10;" },
        { oldText: "const c = 3;", newText: "const c = 30;" },
      ],
    });
    expect(await readFile(filePath, "utf8")).toBe(
      "const a = 10;\nconst b = 2;\nconst c = 30;\n",
    );
    expect(ok.details).toMatchObject({ hunksApplied: 2, firstChangedLine: 1 });
  });

  it("renames every exact occurrence in one edit with replaceAll", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rook-fs-rename-"));
    dirs.push(dir);
    const filePath = join(dir, "rename.ts");
    await writeFile(filePath, "oldName();\noldName();\n", "utf8");

    const { read, edit } = toolsMap(dir);
    await read.execute("r1", { path: "rename.ts" });
    await expect(
      edit.execute("e1", {
        path: "rename.ts",
        oldText: "oldName",
        newText: "newName",
      }),
    ).rejects.toThrow(/Found 2 matches/);

    await edit.execute("e2", {
      path: "rename.ts",
      oldText: "oldName",
      newText: "newName",
      replaceAll: true,
    });
    expect(await readFile(filePath, "utf8")).toBe("newName();\nnewName();\n");
  });

  it("supports unique indentation-tolerant fallback and reports line numbers on duplicate matches", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rook-fs-fuzzy-"));
    dirs.push(dir);
    const filePath = join(dir, "indent.ts");
    await writeFile(
      filePath,
      [
        "function demo() {",
        "  const x = 1;",
        "  return x + 1;",
        "}",
        "function dup() { return 1; }",
        "function dup2() { return 1; }",
      ].join("\n"),
      "utf8",
    );

    const { edit } = toolsMap(dir);

    // Duplicate match hints line numbers
    await expect(
      edit.execute("e-dup", {
        path: "indent.ts",
        oldText: "return 1;",
        newText: "return 2;",
      }),
    ).rejects.toThrow(/lines 5, 6/);

    // Indentation-mismatched unique block succeeds and preserves target indentation
    await edit.execute("e-indent", {
      path: "indent.ts",
      oldText: "const x = 1;\nreturn x + 1;",
      newText: "const x = 2;\nreturn x * 2;",
    });
    const after = await readFile(filePath, "utf8");
    expect(after).toContain("  const x = 2;\n  return x * 2;");
  });

  it("rejects stale edit or write when a previously read file changed externally", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rook-fs-stale-"));
    dirs.push(dir);
    const filePath = join(dir, "watched.ts");
    await writeFile(filePath, "export const v = 1;\n", "utf8");

    const { read, edit, write } = toolsMap(dir);
    await read.execute("r1", { path: "watched.ts" });

    // External edit (e.g., Laplace Monaco editor)
    await writeFile(filePath, "export const v = 999;\n", "utf8");

    await expect(
      edit.execute("e1", {
        path: "watched.ts",
        oldText: "export const v = 999;",
        newText: "export const v = 2;",
      }),
    ).rejects.toThrow(/changed on disk since it was last read/);

    await expect(
      write.execute("w1", {
        path: "watched.ts",
        content: "export const v = 2;\n",
      }),
    ).rejects.toThrow(/changed on disk since it was last read/);

    // Re-reading clears staleness and permits edit
    await read.execute("r2", { path: "watched.ts" });
    await edit.execute("e2", {
      path: "watched.ts",
      oldText: "export const v = 999;",
      newText: "export const v = 2;",
    });
    expect(await readFile(filePath, "utf8")).toBe("export const v = 2;\n");
  });

  it("appends instant syntax warnings for broken JSON and TypeScript edits", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rook-fs-syntax-"));
    dirs.push(dir);
    await writeFile(join(dir, "data.json"), '{"ok": true}\n', "utf8");
    await writeFile(join(dir, "code.ts"), "export const a = 1;\n", "utf8");

    const { edit, write } = toolsMap(dir);
    const badJson = await write.execute("w-json", {
      path: "data.json",
      content: '{"ok": true,}',
    });
    expect((badJson.content[0] as { text: string }).text).toContain(
      "[Syntax warning in data.json:",
    );

    const badTs = await edit.execute("e-ts", {
      path: "code.ts",
      oldText: "export const a = 1;",
      newText: "export const a = ;",
    });
    expect((badTs.content[0] as { text: string }).text).toContain(
      "[Syntax warning in code.ts:",
    );
  });

  it("honors .gitignore in find inside a Git repository", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rook-fs-find-"));
    dirs.push(dir);
    execFileSync("git", ["init", "-q"], { cwd: dir });
    await writeFile(join(dir, ".gitignore"), "ignored-dir/\n*.log\n", "utf8");
    await mkdir(join(dir, "src"), { recursive: true });
    await mkdir(join(dir, "ignored-dir"), { recursive: true });
    await writeFile(join(dir, "src", "keep.ts"), "export {};\n", "utf8");
    await writeFile(
      join(dir, "ignored-dir", "skip.ts"),
      "export {};\n",
      "utf8",
    );
    await writeFile(join(dir, "debug.log"), "noise\n", "utf8");

    const { find } = toolsMap(dir);
    const res = await find.execute("f1", { pattern: "**/*" });
    const text = (res.content[0] as { text: string }).text;
    expect(text).toContain("src/keep.ts");
    expect(text).not.toContain("ignored-dir/skip.ts");
    expect(text).not.toContain("debug.log");
  });
});
