import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { TaskReceipt } from "../../src/pi/task-receipt.js";
import { createLoopGuardExtension } from "../../src/pi/pi-agent-gateway.js";

it("distinguishes a mixed edit, an unattributed change, and checks before cancellation", async () => {
  const root = await mkdtemp(join(tmpdir(), "rook-receipt-"));
  try {
    const cwd = await realpath(root);
    const file = (name: string) => join(cwd, name);
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd, stdio: "ignore" });
    git("init");
    await writeFile(file("mixed.ts"), "initial\n");
    await writeFile(file("readme.md"), "initial\n");
    git("add", ".");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      "Initial",
    );
    await writeFile(file("mixed.ts"), "user change\n");
    await writeFile(file("readme.md"), "already dirty\n");

    const receipt = new TaskReceipt(cwd);
    receipt.started("bash", "test", {
      command: "npm run typecheck -- --sensitive-argument=placeholder",
    });
    receipt.finished("test", false);
    expect(receipt.render()).toContain("Passed when run: npm run typecheck");

    // Compound chained shell command records and tracks each recognized sub-check
    receipt.started("bash", "compound", {
      command: "npm run lint && npx vitest run tests/foo.test.ts",
    });
    receipt.finished("compound", false);
    expect(receipt.render()).toContain("Passed when run: npm run lint");
    expect(receipt.render()).toContain("Passed when run: npx vitest");
    await writeFile(file("readme.md"), "external editor change\n");
    expect(receipt.render()).toContain(
      "workspace change (freshness uncertain)",
    );
    receipt.started("edit", "edit", { path: file("mixed.ts") });
    await writeFile(file("mixed.ts"), "user and Rook change\n");
    receipt.finished("edit", false);
    await writeFile(file("readme.md"), "unattributed change\n");
    receipt.blocked(
      "bash",
      "blocked",
      { command: "node --test src/cache.test.mjs" },
      "The required Bubblewrap sandbox runtime is unavailable.",
    );
    receipt.outcome = "cancelled";

    const text = receipt.render();
    expect(text).toContain("Build-mode run cancelled");
    expect(text).toContain("Successful Rook edit/write: mixed.ts");
    expect(text).toContain("Dirty at run start: mixed.ts, readme.md");
    expect(text).toContain(
      "Observed dirty-state changes not attributed to file tools: readme.md",
    );
    expect(text).toContain(
      "Passed before a later operation or workspace change (freshness uncertain): npm run typecheck",
    );
    expect(text).toContain("Blocked (sandbox unavailable): node --test");
    expect(text).not.toContain("placeholder");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("marks request-ceiling task receipts incomplete", () => {
  const receipt = new TaskReceipt(process.cwd());
  receipt.markIncomplete(
    "provider-request ceiling reached before a final response",
  );

  expect(receipt.isIncomplete).toBe(true);
  expect(receipt.outcome).toBe("failed");
  expect(receipt.render()).toContain("Build-mode run failed · task receipt");
  expect(receipt.render()).toContain(
    "Incomplete: provider-request ceiling reached before a final response",
  );
});

it("detects and blocks repetitive duplicate tool calls with loop guard", () => {
  const guard = createLoopGuardExtension();
  const listeners: Record<string, ((event: any) => any)[]> = {};
  const mockPi: any = {
    on(event: string, handler: any) {
      (listeners[event] ??= []).push(handler);
    },
  };
  guard(mockPi);

  const triggerTool = (name: string, input: any) => {
    let result: any;
    for (const l of listeners["tool_call"] ?? []) {
      const res = l({ toolName: name, input, toolCallId: "1" });
      if (res) result = res;
    }
    return result;
  };

  expect(triggerTool("bash", { command: "pnpm test" })).toBeUndefined();
  expect(triggerTool("bash", { command: "pnpm test" })).toBeUndefined();
  const third = triggerTool("bash", { command: "pnpm test" });
  expect(third).toMatchObject({
    block: true,
    reason: expect.stringContaining("Stall detected: identical tool call"),
  });

  // Different command resets counter
  expect(triggerTool("bash", { command: "ls" })).toBeUndefined();
});

it("computes structured TaskReceiptSummary states accurately across edits, failures, staleness, and retries", async () => {
  const root = await mkdtemp(join(tmpdir(), "rook-receipt-summary-"));
  try {
    const cwd = await realpath(root);
    const file = (name: string) => join(cwd, name);
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd, stdio: "ignore" });
    git("init");
    await writeFile(file("app.ts"), "export const a = 1;\n");
    git("add", ".");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      "Initial",
    );

    const receipt = new TaskReceipt(cwd);
    expect(receipt.summary().verificationStatus).toBe("no_edits");

    receipt.started("edit", "e1", { path: file("app.ts") });
    await writeFile(file("app.ts"), "export const a = 2;\n");
    receipt.finished("e1", false);
    expect(receipt.summary()).toMatchObject({
      verificationStatus: "unverified",
      editedFiles: ["app.ts"],
      checks: [],
    });

    receipt.started("bash", "c1", { command: "pnpm test" });
    receipt.finished("c1", true);
    expect(receipt.summary().verificationStatus).toBe("failed");

    receipt.started("bash", "c2", { command: "pnpm test" });
    receipt.finished("c2", false);
    expect(receipt.summary().verificationStatus).toBe("verified");

    receipt.started("edit", "e2", { path: file("app.ts") });
    await writeFile(file("app.ts"), "export const a = 3;\n");
    receipt.finished("e2", false);
    expect(receipt.summary().verificationStatus).toBe("stale");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps sequential checks fresh and ignores docs-only edits", async () => {
  const root = await mkdtemp(join(tmpdir(), "rook-receipt-fresh-"));
  try {
    const cwd = await realpath(root);
    const file = (name: string) => join(cwd, name);
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd, stdio: "ignore" });
    git("init");
    await writeFile(file("app.ts"), "export const a = 1;\n");
    await writeFile(file("notes.md"), "notes\n");
    git("add", ".");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      "Initial",
    );

    const docs = new TaskReceipt(cwd, ["make verify"]);
    docs.started("edit", "e0", { path: file("notes.md") });
    await writeFile(file("notes.md"), "changed notes\n");
    docs.finished("e0", false);
    expect(docs.summary().verificationStatus).toBe("no_edits");

    const receipt = new TaskReceipt(cwd, ["make verify"]);
    receipt.started("edit", "e1", { path: file("app.ts") });
    await writeFile(file("app.ts"), "export const a = 2;\n");
    receipt.finished("e1", false);
    receipt.started("bash", "c1", { command: "cargo clippy" });
    receipt.finished("c1", false);
    receipt.started("bash", "c2", { command: "git diff --stat" });
    receipt.finished("c2", false);
    receipt.started("bash", "c3", { command: "make verify" });
    receipt.finished("c3", false);
    expect(receipt.summary()).toMatchObject({
      verificationStatus: "verified",
      checks: [
        { label: "cargo clippy", status: "passed" },
        { label: "make verify", status: "passed" },
      ],
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("sets reproducedFailure only when a check fails before any edit", async () => {
  const root = await mkdtemp(join(tmpdir(), "rook-receipt-repro-"));
  try {
    const cwd = await realpath(root);
    const file = (name: string) => join(cwd, name);
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd, stdio: "ignore" });
    git("init");
    await writeFile(file("app.ts"), "export const bug = true;\n");
    git("add", ".");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      "Initial",
    );

    const reproduced = new TaskReceipt(cwd);
    reproduced.started("bash", "pre-edit-fail", { command: "pnpm test" });
    reproduced.finished("pre-edit-fail", true);
    reproduced.started("edit", "e1", { path: file("app.ts") });
    await writeFile(file("app.ts"), "export const bug = false;\n");
    reproduced.finished("e1", false);
    reproduced.started("bash", "post-edit-pass", { command: "pnpm test" });
    reproduced.finished("post-edit-pass", false);
    expect(reproduced.summary()).toMatchObject({
      verificationStatus: "verified",
      reproducedFailure: true,
    });

    const skippedRepro = new TaskReceipt(cwd);
    skippedRepro.started("edit", "e2", { path: file("app.ts") });
    await writeFile(file("app.ts"), "export const bug = 2;\n");
    skippedRepro.finished("e2", false);
    skippedRepro.started("bash", "post-edit-fail", { command: "pnpm test" });
    skippedRepro.finished("post-edit-fail", true);
    skippedRepro.started("bash", "post-edit-pass", { command: "pnpm test" });
    skippedRepro.finished("post-edit-pass", false);
    expect(skippedRepro.summary().reproducedFailure).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("classifies a check that could not start for a missing tool or module as blocked, not failed", async () => {
  const root = await mkdtemp(join(tmpdir(), "rook-receipt-missing-"));
  try {
    const cwd = await realpath(root);
    const receipt = new TaskReceipt(cwd);
    receipt.started("bash", "missing", { command: "pytest -q" });
    receipt.finished("missing", true, "zsh: command not found: pytest");
    expect(receipt.summary()).toMatchObject({
      verificationStatus: "blocked",
      checks: [{ label: expect.stringContaining("pytest"), status: "blocked" }],
    });

    receipt.started("bash", "missing-module", { command: "npx vitest run" });
    receipt.finished(
      "missing-module",
      true,
      "Error: Cannot find package 'vitest' imported from /repo/x.test.ts",
    );
    expect(receipt.summary().checks).toContainEqual(
      expect.objectContaining({ status: "blocked" }),
    );

    receipt.started("bash", "real-failure", { command: "npm test" });
    receipt.finished(
      "real-failure",
      true,
      "AssertionError: expected 1 to equal 2",
    );
    expect(receipt.summary().verificationStatus).toBe("failed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
