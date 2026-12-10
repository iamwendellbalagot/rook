import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyMcpConfigUpdate } from "../../src/protocol/capabilities.js";
import { createMcpOAuthFileStore } from "../../src/runtime/mcp-oauth-store.js";
import { RookMcpManager } from "../../src/runtime/mcp-manager.js";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "rook-mcp-ws-"));
  const agentDir = await mkdtemp(join(tmpdir(), "rook-mcp-agent-"));
  await mkdir(join(root, ".pi"), { recursive: true });
  await writeFile(
    join(agentDir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        docs: {
          url: "https://docs.example.com/mcp",
          headers: { Authorization: "Bearer secret" },
        },
        off: { command: "definitely-not-a-real-binary", enabled: false },
        broken: {},
      },
    }),
  );
  await writeFile(
    join(root, ".pi", "mcp.json"),
    JSON.stringify({
      mcpServers: { localfs: { command: "node", args: ["server.js"] } },
    }),
  );
  return { root, agentDir };
}

const ECHO_SERVER = `
import { createInterface } from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "echo", version: "1.0.0" } } });
  } else if (msg.method === "tools/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo", description: "Echo text", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] } });
  } else if (msg.method === "tools/call") {
    send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: msg.params.arguments.text }] } });
  } else {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unsupported" } });
  }
});
`;

describe("RookMcpManager live stdio servers", () => {
  it("connects an enabled server, runs its tool, and drops the tools when it is disabled", async () => {
    const agentDir = await mkdtemp(join(tmpdir(), "rook-mcp-live-"));
    const serverPath = join(agentDir, "echo-server.mjs");
    await writeFile(serverPath, ECHO_SERVER);
    const writeConfig = (enabled: boolean) =>
      writeFile(
        join(agentDir, "mcp.json"),
        JSON.stringify({
          mcpServers: {
            echo: {
              command: process.execPath,
              args: [serverPath],
              ...(enabled ? {} : { enabled: false }),
            },
          },
        }),
      );
    await writeConfig(true);

    const manager = new RookMcpManager(agentDir, { agentDir });
    await manager.reloadConfigs();
    await manager.connectServer("echo");
    expect(manager.getToolNames()).toContain("mcp__echo__echo");
    expect(manager.statuses()).toEqual([
      expect.objectContaining({
        name: "echo",
        state: "connected",
        toolCount: 1,
      }),
    ]);

    const tool = manager.getTools().find((t) => t.name === "mcp__echo__echo");
    const result = await tool!.execute("call-1", { text: "hello" }, undefined);
    expect(result.content).toEqual([{ type: "text", text: "hello" }]);

    await writeConfig(false);
    await manager.reloadConfigs();
    expect(manager.getToolNames()).not.toContain("mcp__echo__echo");
    expect(manager.statuses()[0]).toMatchObject({ state: "disabled" });
    await manager.disconnectAll();
  });
});

describe("RookMcpManager configuration and status", () => {
  it("lists global servers and hides project servers until the workspace is trusted", async () => {
    const { root, agentDir } = await fixture();
    const manager = new RookMcpManager(root, { agentDir });
    await manager.reloadConfigs();

    const untrusted = Object.fromEntries(
      manager.statuses().map((s) => [s.name, s.state]),
    );
    expect(untrusted).toEqual({
      docs: "disconnected",
      off: "disabled",
      broken: "error",
    });

    await manager.setProjectTrusted(true);
    const trusted = Object.fromEntries(
      manager.statuses().map((s) => [s.name, s.state]),
    );
    expect(trusted.localfs).toBe("disconnected");
    expect(manager.statuses().find((s) => s.name === "broken")?.error).toEqual(
      expect.any(String),
    );
    expect(manager.statuses().every((s) => s.toolCount === null)).toBe(true);
  });

  it("refuses to connect a project server while the workspace is untrusted", async () => {
    const { root, agentDir } = await fixture();
    const manager = new RookMcpManager(root, { agentDir });
    await manager.reloadConfigs();
    await expect(manager.connectServer("localfs")).rejects.toThrow();
  });
});

describe("mcp-oauth-store", () => {
  it("keeps pi's mcp-auth.json entries, clears only tokens, and writes owner-only", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rook-mcp-auth-"));
    const file = join(dir, "mcp-auth.json");
    const serverUrl = "https://docs.example.com/mcp";
    await writeFile(file, JSON.stringify({ "other|x": { serverUrl: "x" } }));

    const store = createMcpOAuthFileStore(file, "docs", serverUrl);
    store.save({
      serverUrl,
      clientInformation: { client_id: "client-1" },
      tokens: { access_token: "a", token_type: "Bearer", refresh_token: "r" },
      tokensExpireAt: 1,
    });

    const saved = JSON.parse(await readFile(file, "utf8"));
    expect(Object.keys(saved).sort()).toEqual([
      "mcp__docs|https://docs.example.com/mcp",
      "other|x",
    ]);

    store.clearTokens();
    const after = await store.load();
    expect(after?.tokens).toBeUndefined();
    expect(after?.clientInformation).toEqual({ client_id: "client-1" });
    expect(JSON.parse(await readFile(file, "utf8"))["other|x"]).toEqual({
      serverUrl: "x",
    });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it("refuses to overwrite an unreadable auth file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rook-mcp-auth-bad-"));
    const file = join(dir, "mcp-auth.json");
    await writeFile(file, "not json");
    const store = createMcpOAuthFileStore(
      file,
      "docs",
      "https://x.example/mcp",
    );
    expect(() => store.save({ serverUrl: "https://x.example/mcp" })).toThrow();
    expect(await readFile(file, "utf8")).toBe("not json");
  });
});

describe("mcp/update edit", () => {
  it("changes the endpoint of an existing server and keeps its headers", async () => {
    const { root, agentDir } = await fixture();
    await applyMcpConfigUpdate(
      root,
      {
        action: "edit",
        scope: "global",
        name: "docs",
        transport: "http",
        url: "https://docs2.example.com/mcp",
      },
      { agentDir },
    );
    const servers = JSON.parse(
      await readFile(join(agentDir, "mcp.json"), "utf8"),
    ).mcpServers;
    expect(servers.docs).toEqual({
      url: "https://docs2.example.com/mcp",
      headers: { Authorization: "Bearer secret" },
    });
  });

  it("rejects editing a server that does not exist", async () => {
    const { root, agentDir } = await fixture();
    await expect(
      applyMcpConfigUpdate(
        root,
        {
          action: "edit",
          scope: "global",
          name: "missing",
          transport: "http",
          url: "https://docs.example.com/mcp",
        },
        { agentDir },
      ),
    ).rejects.toThrow(/was not found/);
  });
});
