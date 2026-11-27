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

  it("blocks MCP in Plan mode and grants individual MCP tools in Build mode", async () => {
    const { policy } = await workspace();
    policy.setExternalAccessPrompt(async () => "session");
    expect(
      (await policy.check("mcp__github__delete", {}, "plan")).allowed,
    ).toBe(false);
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
              "pnpm exec prettier --write pnpm-lock.yaml && git diff -- pnpm-lock.yaml && pnpm install --frozen-lockfile --ignore-scripts && npm ci --offline --ignore-scripts --no-audit --no-fund --prefix experiments/01-feasibility/desktop-probe",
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
});
