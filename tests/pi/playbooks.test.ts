import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BUILTIN_PLAYBOOKS,
  createPlaybookTool,
  loadPlaybooks,
  PLAYBOOK_TOOL_NAME,
} from "../../src/pi/playbooks.js";
import type { TaskChecklistItem } from "../../src/pi/task-checklist.js";

const roots: string[] = [];

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("Rook engineering playbooks", () => {
  it("loads built-in playbooks and seeds ordered rook_todo items when activated", async () => {
    const root = await tempDir("rook-playbooks-");
    const playbooks = await loadPlaybooks(root);
    expect(playbooks.map((p) => p.name)).toEqual(
      BUILTIN_PLAYBOOKS.map((p) => p.name),
    );
    expect(playbooks.every((p) => p.source === "builtin")).toBe(true);

    let seeded: TaskChecklistItem[] = [];
    const onSeed = vi.fn((tasks: TaskChecklistItem[]) => {
      seeded = tasks;
    });
    const tool = createPlaybookTool(() => playbooks, onSeed);
    expect(tool.name).toBe(PLAYBOOK_TOOL_NAME);

    const result = await tool.execute(
      "pb-1",
      { name: "bug-fix" },
      undefined,
      undefined,
      {} as never,
    );
    expect(onSeed).toHaveBeenCalledOnce();
    expect(seeded.length).toBeGreaterThanOrEqual(4);
    expect(seeded[0]).toMatchObject({
      id: "bug-fix-1",
      title: "Investigate root cause and callers",
      status: "in_progress",
    });
    expect(seeded[1]?.status).toBe("pending");
    expect(JSON.stringify(result)).toContain(
      "Reproduce failure before editing",
    );

    await expect(
      tool.execute(
        "pb-bad",
        { name: "nope" },
        undefined,
        undefined,
        {} as never,
      ),
    ).rejects.toThrow("Unknown playbook 'nope'");
  });

  it("loads .rook/playbooks/*.md overrides safely and rejects symlinks", async () => {
    const root = await tempDir("rook-playbooks-custom-");
    const outside = await tempDir("rook-playbooks-outside-");
    await mkdir(join(root, ".rook", "playbooks"), { recursive: true });
    await writeFile(
      join(root, ".rook", "playbooks", "bug-fix.md"),
      [
        "---",
        'description: "Project bug-fix override"',
        "steps:",
        "  - Inspect failing API contract",
        "  - Reproduce with vitest",
        "  - Patch root cause and verify",
        "---",
        "Always check edge payloads before patching.",
      ].join("\n"),
    );
    await writeFile(
      join(root, ".rook", "playbooks", "migration.md"),
      [
        "## Steps",
        "1. Snapshot schema baseline",
        "2. Apply idempotent migration",
        "3. Verify rollback safety",
        "",
        "## Rules",
        "Never drop columns in place.",
      ].join("\n"),
    );
    await writeFile(join(outside, "evil.md"), "# evil\n");
    await symlink(
      join(outside, "evil.md"),
      join(root, ".rook", "playbooks", "evil.md"),
    );

    const loaded = await loadPlaybooks(root);
    const customBug = loaded.find((p) => p.name === "bug-fix");
    const migration = loaded.find((p) => p.name === "migration");
    expect(customBug).toMatchObject({
      source: "project",
      description: "Project bug-fix override",
      steps: [
        "Inspect failing API contract",
        "Reproduce with vitest",
        "Patch root cause and verify",
      ],
    });
    expect(migration).toMatchObject({
      source: "project",
      steps: [
        "Snapshot schema baseline",
        "Apply idempotent migration",
        "Verify rollback safety",
      ],
    });
    expect(loaded.find((p) => p.name === "evil")).toBeUndefined();
    expect(loaded.filter((p) => p.name === "bug-fix")).toHaveLength(1);
  });
});
