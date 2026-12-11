import {
  mkdtemp,
  mkdir,
  rm,
  writeFile,
  realpath,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ToolPolicy } from "../../src/policy/tool-policy.js";
import {
  Permissions,
  type PermissionConfiguration,
} from "../../src/policy/permissions.js";

const roots: string[] = [];
async function workspace(layers: PermissionConfiguration[] = []) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "rook-policy-")));
  roots.push(root);
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src/main.ts"), "export {};");
  return {
    root,
    policy: new ToolPolicy(root, Permissions.configured(root, layers)),
  };
}
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("host tool permissions", () => {
  it("allows bounded session history lookup in Plan mode", async () => {
    const { policy } = await workspace();
    expect(
      await policy.check(
        "rook_history",
        { query: "prior decision" },
        "history",
      ),
    ).toMatchObject({ allowed: true });
  });

  it("rejects invalid approval responses and reserves execution across async path checks", async () => {
    const { policy } = await workspace();
    policy.setMode("build");
    policy.setExternalAccessPrompt(async () => undefined as never);
    expect(
      (await policy.check("bash", { command: "gh issue list" }, "invalid"))
        .allowed,
    ).toBe(false);
    policy.setExternalAccessPrompt(async () => "once");
    const decisions = await Promise.all([
      policy.check("bash", { command: "cat /outside/missing" }, "one"),
      policy.check("bash", { command: "gh issue list" }, "two"),
    ]);
    expect(decisions.filter((item) => item.allowed)).toHaveLength(1);
  });
  it("requires shell approval for prompting runners, never automatically migrates grants, and allows prefix reruns", async () => {
    const { policy } = await workspace();
    expect(
      (await policy.check("bash", { command: "gh issue list" }, "plan"))
        .allowed,
    ).toBe(false);
    policy.setMode("build");
    expect(
      (await policy.check("bash", { command: "gh issue list" }, "headless"))
        .allowed,
    ).toBe(false);
    const requests: any[] = [];
    policy.setExternalAccessPrompt(async (request) => {
      requests.push(request);
      return "session";
    });
    expect(
      (await policy.check("bash", { command: "gh issue list" }, "first"))
        .allowed,
    ).toBe(true);
    expect(requests[0]).toMatchObject({
      sandboxed: false,
      permissionResources: [{ action: "shell", resource: "gh issue *" }],
    });
    expect(
      (await policy.check("write", { path: "src/main.ts" }, "concurrent"))
        .allowed,
    ).toBe(false);
    policy.finish("first", "bash", false);
    expect(
      (await policy.check("bash", { command: "gh issue list" }, "again"))
        .allowed,
    ).toBe(true);
    policy.finish("again");
    expect(
      (await policy.check("bash", { command: "gh issue view 12" }, "rerun"))
        .allowed,
    ).toBe(true);
    policy.finish("rerun");
    expect(requests).toHaveLength(1);
    expect(
      (await policy.check("bash", { command: "gh pr list" }, "different"))
        .allowed,
    ).toBe(true);
    policy.finish("different");
    expect(requests).toHaveLength(2);
  });

  it("enforces higher authority policies and checks every extracted command", async () => {
    const { policy } = await workspace([
      {
        permissions: [{ action: "shell", resource: "*", effect: "allow" }],
        policies: [
          { action: "tool.use", resource: "shell:git push *", effect: "allow" },
        ],
      },
      {
        policies: [
          { action: "tool.use", resource: "shell:git push *", effect: "deny" },
        ],
      },
    ]);
    policy.setMode("build");
    expect(
      (
        await policy.check(
          "bash",
          { command: "git status && git 'push' origin" },
          "push",
        )
      ).allowed,
    ).toBe(false);
    expect(
      (await policy.check("bash", { command: "git status" }, "status")).allowed,
    ).toBe(true);
  });

  it("fails closed on uninspectable syntax when shell denials exist", async () => {
    const { policy } = await workspace([
      {
        permissions: [
          { action: "shell", resource: "*", effect: "allow" },
          { action: "shell", resource: "rm *", effect: "deny" },
        ],
      },
    ]);
    policy.setMode("build");
    for (const command of [
      "echo $(rm a)",
      "if true; then rm a; fi",
      "eval 'rm a'",
      "echo hi > output",
    ])
      expect((await policy.check("bash", { command }, command)).allowed).toBe(
        false,
      );
  });

  it("requires unsaveable one-time approval for dynamic syntax even with broad allow", async () => {
    const { policy } = await workspace([
      {
        permissions: [
          { action: "shell", resource: "*", effect: "allow" },
          { action: "external_directory", resource: "*", effect: "allow" },
        ],
      },
    ]);
    policy.setMode("build");
    policy.setExternalAccessPrompt(async (request) => {
      expect(request.rememberAllowed).toBe(false);
      return "session";
    });
    expect(
      (await policy.check("bash", { command: "echo $HOME" }, "dynamic"))
        .allowed,
    ).toBe(false);
    policy.setExternalAccessPrompt(async () => "once");
    expect(
      (await policy.check("bash", { command: "echo $HOME" }, "once")).allowed,
    ).toBe(true);
  });

  it("allows MCP in Plan mode only as one-time approval and grants individual MCP tools in Build mode", async () => {
    const { policy } = await workspace();
    policy.setExternalAccessPrompt(async () => "session");
    expect(
      (await policy.check("mcp__github__delete", {}, "plan")).allowed,
    ).toBe(false);
    policy.setExternalAccessPrompt(async (request) => {
      expect(request.rememberAllowed).toBe(false);
      return "once";
    });
    expect(
      (await policy.check("mcp__github__delete", {}, "plan-once")).allowed,
    ).toBe(true);
    policy.setMode("build");
    policy.setExternalAccessPrompt(undefined);
    expect(
      (await policy.check("mcp__github__delete", {}, "host")).allowed,
    ).toBe(false);
    policy.setExternalAccessPrompt(async () => "session");
    expect((await policy.check("mcp__github__read", {}, "grant")).allowed).toBe(
      true,
    );
    policy.setExternalAccessPrompt(undefined);
    expect(
      (await policy.check("mcp__github__read", {}, "granted")).allowed,
    ).toBe(true);
    expect(
      (await policy.check("mcp__github__delete", {}, "other")).allowed,
    ).toBe(false);
  });

  it("expires approvals when mode changes and releases execution reservations", async () => {
    const { policy } = await workspace();
    policy.setMode("build");
    policy.setExternalAccessPrompt(async () => {
      policy.setMode("plan");
      return "once";
    });
    expect(
      (await policy.check("bash", { command: "gh pr view 1" }, "expired"))
        .allowed,
    ).toBe(false);
    policy.setMode("build");
    expect(
      (await policy.check("edit", { path: "src/main.ts" }, "edit")).allowed,
    ).toBe(true);
  });

  it("checks canonical external paths, including links, and protects permission files", async () => {
    const { root, policy } = await workspace();
    const { root: outside } = await workspace();
    await symlink(outside, join(root, "linked"));
    expect(
      (await policy.check("read", { path: "linked/src/main.ts" }, "outside"))
        .allowed,
    ).toBe(false);
    policy.setExternalAccessPrompt(async (request) => {
      expect(request.permissionResources).toContainEqual({
        action: "external_directory",
        resource: `${outside}/src/*`,
      });
      return "once";
    });
    expect(
      (await policy.check("read", { path: "linked/src/main.ts" }, "approved"))
        .allowed,
    ).toBe(true);
    policy.setMode("build");
    expect(
      (
        await policy.check(
          "write",
          { path: ".rook/permissions.json" },
          "config",
        )
      ).allowed,
    ).toBe(false);
  });

  it("redacts nested secrets in unknown tool requests", async () => {
    const { policy } = await workspace();
    policy.setMode("build");
    policy.setExternalAccessPrompt(async (request) => {
      expect(JSON.stringify(request)).not.toContain("private-token");
      return "deny";
    });
    expect(
      (
        await policy.check(
          "plugin_upload",
          { nested: { apiToken: "private-token" } },
          "secret",
        )
      ).allowed,
    ).toBe(false);
  });

  it("allows session output artifacts for read while protecting unrelated external temp files", async () => {
    const { policy } = await workspace();
    const tempDir = await realpath(await mkdtemp(join(tmpdir(), "rook-art-")));
    roots.push(tempDir);
    const artifact = join(tempDir, "pi-bash-123.log");
    const other = join(tempDir, "other.txt");
    await writeFile(artifact, "line1\n");
    await writeFile(other, "secret\n");
    await policy.allowSessionArtifact(artifact);
    expect(
      (await policy.check("read", { path: artifact }, "art")).allowed,
    ).toBe(true);
    expect((await policy.check("read", { path: other }, "other")).allowed).toBe(
      false,
    );
  });

  it("allows parallel read and inspect calls while keeping mutations serialized", async () => {
    const { policy } = await workspace();
    expect(
      (await policy.check("rook_search", { query: "export" }, "s1")).allowed,
    ).toBe(true);
    expect((await policy.check("rook_inspect", {}, "i1")).allowed).toBe(true);
    policy.setMode("build");
    expect(
      (await policy.check("edit", { path: "src/main.ts" }, "e1")).allowed,
    ).toBe(true);
    expect(
      (await policy.check("rook_search", { query: "export" }, "s2")).allowed,
    ).toBe(true);
    expect(
      (await policy.check("edit", { path: "src/main.ts" }, "e2")).allowed,
    ).toBe(false);
  });

  it("auto-allows safe read-only workspace shell commands unless denied or reading restricted files, and never widens interpreters", async () => {
    const { root, policy } = await workspace([
      {
        permissions: [
          { action: "shell", resource: "git log *", effect: "ask" },
        ],
      },
    ]);
    await writeFile(join(root, ".env"), "SECRET=1\n");
    policy.setMode("build");
    expect(
      (
        await policy.check(
          "bash",
          { command: "git status && rg export src/main.ts 2>&1 | head -n 5" },
          "ro1",
        )
      ).allowed,
    ).toBe(true);
    policy.finish("ro1");
    expect(
      (await policy.check("bash", { command: "git log -n 5" }, "explicit-ask"))
        .allowed,
    ).toBe(false);
    expect(
      (await policy.check("bash", { command: "cat .env" }, "sensitive"))
        .allowed,
    ).toBe(false);
    expect(
      (
        await policy.check(
          "bash",
          { command: "git -c alias.s=!id status" },
          "git-c",
        )
      ).allowed,
    ).toBe(false);
    const prompts: any[] = [];
    policy.setExternalAccessPrompt(async (request) => {
      prompts.push(request);
      return "session";
    });
    expect(
      (
        await policy.check(
          "bash",
          { command: "node -e 'console.log(1)'" },
          "node1",
        )
      ).allowed,
    ).toBe(true);
    policy.finish("node1");
    expect(prompts[0]?.permissionResources).toEqual([
      { action: "shell", resource: "node -e console.log(1)" },
    ]);
    policy.setExternalAccessPrompt(undefined);
    expect(
      (
        await policy.check(
          "bash",
          {
            command:
              "command -v cargo && cargo tree --manifest-path src-tauri/Cargo.toml --locked --offline -i glib",
          },
          "ro-cargo",
        )
      ).allowed,
    ).toBe(true);
    policy.finish("ro-cargo");
    expect(
      (
        await policy.check(
          "bash",
          { command: "command rm -rf /" },
          "bad-command",
        )
      ).allowed,
    ).toBe(false);
    expect(
      (
        await policy.check(
          "bash",
          { command: "cargo tree -i glib" },
          "unlocked-cargo",
        )
      ).allowed,
    ).toBe(false);
    expect(
      (
        await policy.check(
          "bash",
          {
            command:
              "pnpm exec prettier --write pnpm-lock.yaml && git diff -- pnpm-lock.yaml",
          },
          "dev-chain",
        )
      ).allowed,
    ).toBe(true);
    policy.finish("dev-chain");
    expect(
      (
        await policy.check(
          "bash",
          {
            command:
              'git add src/main.ts && git commit -m "ok" && cargo check --locked && ./node_modules/.bin/tsc --noEmit && npm test',
          },
          "dev-checks",
        )
      ).allowed,
    ).toBe(true);
    policy.finish("dev-checks");
    expect(
      (
        await policy.check(
          "bash",
          {
            command:
              "pnpm --offline why dompurify; cargo tree --manifest-path src-tauri/Cargo.toml --locked --offline --target all -i glib; git -C src status",
          },
          "leading-flags",
        )
      ).allowed,
    ).toBe(true);
    policy.finish("leading-flags");
    for (const unsafe of [
      "npm install left-pad",
      "pnpm exec rm -rf src",
      "pnpm dlx evil-pkg",
      "git push origin main",
      "prettier --write .env",
      "prettier --write .rook/permissions.json",
    ]) {
      expect(
        (await policy.check("bash", { command: unsafe }, unsafe)).allowed,
      ).toBe(false);
    }
  });

  it("never bootstraps environments under auto-approve: installs need explicit one-time approval", async () => {
    const { policy } = await workspace();
    policy.setMode("build");
    policy.setAutoApprove(true);
    const requests: any[] = [];
    policy.setExternalAccessPrompt(async (req) => {
      requests.push(req);
      return "deny";
    });
    const installs = [
      "npm install",
      "pnpm install --frozen-lockfile --ignore-scripts",
      "npm ci --offline --ignore-scripts",
      "pip install pytest",
      "python3 -m venv .venv",
      "uv venv && uv sync",
      "poetry install",
      "brew install jq",
      "cargo install ripgrep",
      "npx -y create-something",
      "npx tsx scripts/check.ts",
      "npx --package=left-pad node -e 1",
      "NODE_ENV=test npx left-pad",
      "echo $(npx left-pad)",
      "cd app && npx tsx scripts/check.ts",
    ];
    for (const [index, command] of installs.entries()) {
      const id = `install-${index}`;
      expect(
        (await policy.check("bash", { command }, id)).allowed,
        command,
      ).toBe(false);
      expect(requests.at(-1)).toMatchObject({
        rememberAllowed: false,
        reason: expect.stringContaining("Environment or package install"),
      });
      policy.finish(id);
    }
    expect(requests).toHaveLength(installs.length);
    policy.setExternalAccessPrompt(async () => "once");
    expect(
      (
        await policy.check(
          "bash",
          { command: "pip install pytest" },
          "approved",
        )
      ).allowed,
    ).toBe(true);
    policy.finish("approved");
  });

  it("keeps existing project checks running without prompts under auto-approve", async () => {
    const { policy } = await workspace();
    policy.setMode("build");
    policy.setAutoApprove(true);
    policy.setExternalAccessPrompt(async () => {
      throw new Error("verification checks must not prompt");
    });
    for (const [index, command] of [
      "npm test",
      "pnpm run typecheck",
      "npx vitest run tests/policy",
      "cargo test --locked --lib",
    ].entries()) {
      const id = `check-${index}`;
      expect(
        (await policy.check("bash", { command }, id)).allowed,
        command,
      ).toBe(true);
      policy.finish(id);
    }
  });

  it("auto-approves local CLI checks, including npx with flags and compound commands", async () => {
    const { policy } = await workspace();
    policy.setMode("build");
    policy.setAutoApprove(true);
    policy.setExternalAccessPrompt(async (request) => {
      throw new Error(
        `unexpected prompt: ${JSON.stringify(request.permissionResources)}`,
      );
    });
    const commands = [
      "npx tsc --noEmit",
      "npx --no-install tsc --noEmit",
      "npx -q vitest run tests/policy",
      "NODE_ENV=test npx vitest run",
      "npx tsc --noEmit 2>&1 | tail -20",
      "./node_modules/.bin/tsc --noEmit",
      "pnpm exec tsc --noEmit",
      "cd src && npx tsc --noEmit",
    ];
    const blocked: string[] = [];
    for (const [index, command] of commands.entries()) {
      const id = `local-cli-${index}`;
      const decision = await policy.check("bash", { command }, id);
      if (!decision.allowed) blocked.push(`${command} => ${decision.reason}`);
      policy.finish(id);
    }
    expect(blocked).toEqual([]);
  });

  it("auto-approves npx of packages already installed in the workspace or the directory cd'd into", async () => {
    const { root, policy } = await workspace();
    const external = await realpath(await mkdtemp(join(tmpdir(), "rook-ext-")));
    roots.push(external);
    for (const dir of [root, join(root, "app"), external]) {
      await mkdir(join(dir, "node_modules", ".bin"), { recursive: true });
      await writeFile(join(dir, "node_modules", ".bin", "react-scripts"), "");
    }
    policy.setMode("build");
    policy.setAutoApprove(true);
    policy.setExternalAccessPrompt(async (request) => {
      throw new Error(
        `unexpected prompt: ${JSON.stringify(request.permissionResources)}`,
      );
    });
    const commands = [
      'CI=true npx react-scripts test --watchAll=false src/main -u 2>&1 | grep -E "^(Tests:)"',
      "cd app && CI=true npx react-scripts test 2>&1 | tail -5",
      `cd ${external} && CI=true npx react-scripts test --watchAll=false 2>&1 | grep -E "^(Tests:)"`,
    ];
    const blocked: string[] = [];
    for (const [index, command] of commands.entries()) {
      const id = `local-install-${index}`;
      const decision = await policy.check("bash", { command }, id);
      if (!decision.allowed) blocked.push(`${command} => ${decision.reason}`);
      policy.finish(id);
    }
    expect(blocked).toEqual([]);
  });

  it("flags destructive commands and wildcards as unrememberable and enforces auto-approve safety floor", async () => {
    const { policy } = await workspace();
    policy.setMode("build");

    const requests: any[] = [];
    policy.setExternalAccessPrompt(async (req) => {
      requests.push(req);
      return "once";
    });

    // Glob in shell command requires approval and has rememberAllowed: false
    const globRes = await policy.check(
      "bash",
      { command: "cat .env*" },
      "glob-test",
    );
    expect(globRes.allowed).toBe(true);
    expect(requests[requests.length - 1]).toMatchObject({
      rememberAllowed: false,
    });
    policy.finish("glob-test");

    // Destructive command git restore requires approval and has destructive: true and rememberAllowed: false
    const restoreRes = await policy.check(
      "bash",
      { command: "git restore src/main.ts" },
      "restore-test",
    );
    expect(restoreRes.allowed).toBe(true);
    expect(requests[requests.length - 1]).toMatchObject({
      destructive: true,
      rememberAllowed: false,
    });
    policy.finish("restore-test");

    // Destructive rm -rf requires approval and has destructive: true
    const rmRes = await policy.check(
      "bash",
      { command: "rm -rf src" },
      "rm-test",
    );
    expect(rmRes.allowed).toBe(true);
    expect(requests[requests.length - 1]).toMatchObject({
      destructive: true,
      rememberAllowed: false,
    });
    policy.finish("rm-test");

    // Safe npm run script is auto-allowed
    const runTestRes = await policy.check(
      "bash",
      { command: "pnpm run test" },
      "run-test",
    );
    expect(runTestRes.allowed).toBe(true);
    policy.finish("run-test");

    // Custom npm run script requires approval
    const runCustomRes = await policy.check(
      "bash",
      { command: "pnpm run deploy" },
      "run-custom",
    );
    expect(runCustomRes.allowed).toBe(true);
    expect(requests[requests.length - 1].command).toBe("pnpm run deploy");
    policy.finish("run-custom");

    // Enable auto-approve
    policy.setAutoApprove(true);
    expect(policy.isAutoApproveEnabled()).toBe(true);
    const preCount = requests.length;

    // Safe read-only or build command with prompt needed should be auto-approved without prompting
    const autoApprovedRes = await policy.check(
      "bash",
      { command: "pnpm run deploy" },
      "auto-approve-run",
    );
    expect(autoApprovedRes.allowed).toBe(true);
    expect(autoApprovedRes.autoApproved).toBe(true);
    expect(requests.length).toBe(preCount); // Handler not called!
    policy.finish("auto-approve-run");

    // BUT destructive command STILL triggers prompt and is NEVER auto-approved!
    const autoDestructiveRes = await policy.check(
      "bash",
      { command: "git reset --hard HEAD" },
      "hard-reset",
    );
    expect(autoDestructiveRes.allowed).toBe(true);
    expect(requests.length).toBe(preCount + 1); // Prompt was triggered!
    expect(requests[requests.length - 1]).toMatchObject({
      destructive: true,
      rememberAllowed: false,
    });
    policy.finish("hard-reset");
  });

  it("permits concurrent mutations on distinct files while blocking same-file or shell concurrency", async () => {
    const { policy } = await workspace();
    policy.setMode("build");

    // Mutation on file A
    const editA = await policy.check("write", { path: "src/a.ts" }, "edit-a");
    expect(editA.allowed).toBe(true);

    // Concurrent mutation on distinct file B is permitted!
    const editB = await policy.check("write", { path: "src/b.ts" }, "edit-b");
    expect(editB.allowed).toBe(true);

    // Concurrent mutation on file A while edit-a is active is blocked
    const editA2 = await policy.check("write", { path: "src/a.ts" }, "edit-a2");
    expect(editA2.allowed).toBe(false);
    expect(editA2.reason).toContain("concurrent execution is denied");

    // Concurrent shell command while mutations are active is blocked
    const shellRes = await policy.check("bash", { command: "ls" }, "shell-cmd");
    expect(shellRes.allowed).toBe(false);

    // Reads on any file are permitted concurrently
    const readRes = await policy.check("read", { path: "src/a.ts" }, "read-a");
    expect(readRes.allowed).toBe(true);

    // Finishing edit-a allows subsequent mutation on file A
    policy.finish("edit-a");
    const editA3 = await policy.check("write", { path: "src/a.ts" }, "edit-a3");
    expect(editA3.allowed).toBe(true);

    policy.finish("edit-b");
    policy.finish("edit-a3");
  });
});
