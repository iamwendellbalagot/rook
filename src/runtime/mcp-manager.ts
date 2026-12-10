import { readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import {
  createMcpToolName,
  limitMcpContent,
  McpClient,
  normalizeMcpInputSchema,
  StdioTransport,
  StreamableHttpTransport,
  toLlmContent,
  validateMcpServerConfig,
  type McpServerConfig,
  type Tool as McpTool,
} from "@earendil-works/pi-mcp";
import {
  completeMcpSignIn,
  createMcpAuthProvider,
  listenForLoopbackSignIn,
  McpOAuthAuthorizationRequiredError,
  type McpOAuthSettings,
  type McpSignInOptions,
  type McpSignInRedirect,
  type McpSignInStart,
  type OAuthCallbackServer,
  type OAuthChallenge,
  startMcpSignIn,
  waitForLoopbackSignIn,
} from "@earendil-works/pi-mcp/oauth";
import { Type } from "typebox";
import type { McpServerStatus } from "../pi/agent-gateway.js";
import { defineTool, type RookToolDefinition } from "./types.js";
import { CONFIG_DIR_NAME, getAgentDir } from "./paths.js";
import {
  createMcpOAuthFileStore,
  type McpOAuthFileStore,
} from "./mcp-oauth-store.js";
import { ROOK_PACKAGE_VERSION } from "../version.js";

const CONNECT_TIMEOUT_MS = 15_000;
const CLIENT_NAME = "Rook";

interface PendingSignIn {
  controller: AbortController;
  callback: OAuthCallbackServer;
  signIn: McpSignInOptions;
  started: McpSignInRedirect;
}

export interface ManagedMcpServerState {
  name: string;
  scope: "global" | "project";
  config: McpServerConfig;
  enabled: boolean;
  connected: boolean;
  error?: string;
  needsAuth?: boolean;
  challenge?: OAuthChallenge;
  client?: McpClient | undefined;
  connecting?: Promise<void> | undefined;
  pendingSignIn?: PendingSignIn | undefined;
  tools: McpTool[];
}

/**
 * Native Rook MCP server manager built directly on `@earendil-works/pi-mcp`.
 *
 * Replaces `createMcpExtension()` + `createToolSearchExtension()` from
 * `@earendil-works/pi-coding-agent` without pulling in `pi-codemode` / `quickjs-wasi`.
 */
export class RookMcpManager {
  private readonly servers = new Map<string, ManagedMcpServerState>();
  private readonly registeredTools = new Map<string, RookToolDefinition>();
  private readonly toolToServer = new Map<string, string>();
  private readonly oauthStores = new Map<string, McpOAuthFileStore>();
  private projectTrusted: boolean;

  constructor(
    private readonly cwd: string,
    private readonly options: {
      agentDir?: string;
      trustProject?: boolean;
      enabled?: boolean;
    } = {},
  ) {
    this.projectTrusted = options.trustProject === true;
  }

  async setProjectTrusted(trusted: boolean): Promise<void> {
    if (trusted === this.projectTrusted) return;
    this.projectTrusted = trusted;
    await this.reloadConfigs();
  }

  async reloadConfigs(): Promise<void> {
    if (this.options.enabled === false) return;
    const globalPath = join(this.agentDir(), "mcp.json");
    const projectPath = join(this.cwd, CONFIG_DIR_NAME, "mcp.json");

    const globalServers = await readMcpConfigFile(globalPath);
    const projectServers = this.projectTrusted
      ? await readMcpConfigFile(projectPath)
      : {};

    const merged = new Map<
      string,
      { scope: "global" | "project"; raw: unknown }
    >();
    for (const [name, raw] of Object.entries(globalServers)) {
      merged.set(name, { scope: "global", raw });
    }
    for (const [name, raw] of Object.entries(projectServers)) {
      merged.set(name, { scope: "project", raw });
    }

    for (const name of [...this.servers.keys()]) {
      if (!merged.has(name)) {
        await this.disconnectServer(name);
        this.servers.delete(name);
      }
    }

    for (const [name, { scope, raw }] of merged.entries()) {
      const existing = this.servers.get(name);
      const validated = validateMcpServerConfig(name, raw);
      if (validated.kind === "invalid") {
        if (existing?.connected) await this.disconnectServer(name);
        this.servers.set(name, {
          name,
          scope,
          config: {} as McpServerConfig,
          enabled: false,
          connected: false,
          error: validated.error,
          tools: [],
        });
        continue;
      }
      const enabled = validated.config.enabled !== false;
      if (existing) {
        const changed =
          JSON.stringify(existing.config) !== JSON.stringify(validated.config);
        if (existing.connected && (changed || !enabled)) {
          await this.disconnectServer(name);
        }
        if (changed) {
          delete existing.error;
          existing.needsAuth = false;
        }
        existing.scope = scope;
        existing.config = validated.config;
        existing.enabled = enabled;
      } else {
        this.servers.set(name, {
          name,
          scope,
          config: validated.config,
          enabled,
          connected: false,
          tools: [],
        });
      }
    }
  }

  /** Connects every enabled server that has no recorded error. Failures stay on each server. */
  async connectEnabled(): Promise<void> {
    const pending = [...this.servers.values()].filter(
      (state) => state.enabled && !state.connected && !state.error,
    );
    await Promise.allSettled(
      pending.map((state) =>
        withTimeout(this.connectServer(state.name), CONNECT_TIMEOUT_MS),
      ),
    );
  }

  async connectServer(name: string): Promise<void> {
    const state = this.servers.get(name);
    if (!state) throw new Error(`Unknown MCP server: ${name}`);
    if (!state.enabled)
      throw new Error(state.error ?? `MCP server '${name}' is disabled.`);
    if (state.scope === "project" && !this.projectTrusted) {
      throw new Error(
        "Trust this workspace before connecting project MCP servers.",
      );
    }
    if (state.connected && state.client) return;
    if (!state.connecting) {
      state.connecting = this.openConnection(state).finally(() => {
        state.connecting = undefined;
      });
    }
    return state.connecting;
  }

  async disconnectServer(name: string): Promise<void> {
    const state = this.servers.get(name);
    if (!state) return;
    if (state.client) {
      try {
        await state.client.close();
      } catch {
        // ignore
      }
    }
    state.client = undefined;
    state.connected = false;
    state.needsAuth = false;
    state.tools = [];
    for (const [toolName, serverName] of this.toolToServer.entries()) {
      if (serverName === name) {
        this.toolToServer.delete(toolName);
        this.registeredTools.delete(toolName);
      }
    }
  }

  async disconnectAll(): Promise<void> {
    for (const name of [...this.servers.keys()]) {
      this.cancelSignIn(name);
      await this.disconnectServer(name);
    }
  }

  statuses(): McpServerStatus[] {
    return [...this.servers.values()].map((state) => ({
      name: state.name,
      state: statusOf(state),
      toolCount: state.connected ? state.tools.length : null,
      exposure: "direct",
      error: state.error ?? null,
    }));
  }

  /** Connects a stdio server, or starts sign-in for an HTTP server. Returns the browser URL when sign-in needs one. */
  async login(name: string): Promise<string | undefined> {
    const state = this.servers.get(name);
    if (!state || state.connected || !isHttpConfig(state.config)) {
      await this.connectServer(name);
      return undefined;
    }
    return this.startSignIn(name);
  }

  /** Starts sign-in for an OAuth HTTP server. Returns the browser URL, or `undefined` when stored tokens sufficed. */
  private async startSignIn(name: string): Promise<string | undefined> {
    const state = this.requireHttpServer(name);
    this.cancelSignIn(name);
    const url = httpUrl(state.config);
    const store = this.oauthStore(state.name, url);
    const callback = await listenForLoopbackSignIn({
      serverUrl: url,
      store,
      settings: oauthSettings(state.config),
    });
    const controller = new AbortController();
    const signIn: McpSignInOptions = {
      serverUrl: url,
      store,
      settings: oauthSettings(state.config),
      clientName: CLIENT_NAME,
      redirectUrl: callback.redirectUrl,
      ...(state.challenge ? { challenge: state.challenge } : {}),
      signal: controller.signal,
    };
    let started: McpSignInStart;
    try {
      started = await startMcpSignIn(signIn);
    } catch (error) {
      await callback.callback.close().catch(() => undefined);
      throw error;
    }
    if (started.kind === "authorized") {
      await callback.callback.close().catch(() => undefined);
      await this.connectServer(name);
      return undefined;
    }
    state.pendingSignIn = {
      controller,
      callback: callback.callback,
      signIn,
      started,
    };
    return started.authorizationUrl;
  }

  /** Waits for the browser redirect of the sign-in started by `startSignIn`, then connects. */
  async completeSignIn(name: string): Promise<void> {
    const state = this.servers.get(name);
    const pending = state?.pendingSignIn;
    if (!state || !pending) {
      throw new Error(
        `No sign-in is waiting for MCP server '${name}'. Sign in first.`,
      );
    }
    try {
      const response = await waitForLoopbackSignIn({
        callback: pending.callback,
        authorization: pending.started,
        signal: pending.controller.signal,
      });
      await completeMcpSignIn({
        ...pending.signIn,
        authorization: pending.started,
        response,
      });
    } finally {
      if (state.pendingSignIn === pending) state.pendingSignIn = undefined;
      await pending.callback.close().catch(() => undefined);
    }
    await this.connectServer(name);
  }

  /** Disconnects the server and forgets its stored tokens. */
  async signOut(name: string): Promise<void> {
    const state = this.servers.get(name);
    if (!state) throw new Error(`Unknown MCP server: ${name}`);
    this.cancelSignIn(name);
    await this.disconnectServer(name);
    if (isHttpConfig(state.config)) {
      this.oauthStore(name, httpUrl(state.config)).clearTokens();
    }
  }

  getTools(): RookToolDefinition[] {
    const tools = [...this.registeredTools.values()];
    if (tools.length > 0) {
      tools.push(this.createToolSearchTool());
    }
    return tools;
  }

  getToolNames(): string[] {
    return this.getTools().map((t) => t.name);
  }

  private agentDir(): string {
    return this.options.agentDir ?? getAgentDir();
  }

  private oauthStore(name: string, url: string): McpOAuthFileStore {
    const key = `${name}|${url}`;
    let store = this.oauthStores.get(key);
    if (!store) {
      store = createMcpOAuthFileStore(
        join(this.agentDir(), "mcp-auth.json"),
        name,
        url,
      );
      this.oauthStores.set(key, store);
    }
    return store;
  }

  private requireHttpServer(name: string): ManagedMcpServerState {
    const state = this.servers.get(name);
    if (!state) throw new Error(`Unknown MCP server: ${name}`);
    if (!state.enabled)
      throw new Error(state.error ?? `MCP server '${name}' is disabled.`);
    if (state.scope === "project" && !this.projectTrusted) {
      throw new Error(
        "Trust this workspace before connecting project MCP servers.",
      );
    }
    httpUrl(state.config);
    return state;
  }

  private cancelSignIn(name: string): void {
    const state = this.servers.get(name);
    const pending = state?.pendingSignIn;
    if (!state || !pending) return;
    state.pendingSignIn = undefined;
    pending.controller.abort();
    void pending.callback.close().catch(() => undefined);
  }

  private async openConnection(state: ManagedMcpServerState): Promise<void> {
    const client = new McpClient({
      name: "rook-agent",
      version: ROOK_PACKAGE_VERSION,
    });
    try {
      await client.connect(this.createTransport(state));
      const listed = await client.listTools();
      state.client = client;
      state.connected = true;
      state.needsAuth = false;
      delete state.error;
      state.tools = listed;
      this.rebuildToolsForServer(state);
    } catch (error) {
      state.connected = false;
      if (error instanceof McpOAuthAuthorizationRequiredError) {
        state.needsAuth = true;
        delete state.error;
      } else {
        state.error = error instanceof Error ? error.message : String(error);
      }
      try {
        await client.close();
      } catch {
        // ignore
      }
      throw error;
    }
  }

  private createTransport(state: ManagedMcpServerState) {
    const config = state.config;
    if ("command" in config && typeof config.command === "string") {
      return new StdioTransport({
        command: config.command,
        ...(config.args ? { args: config.args } : {}),
        env: { PATH: guiSafePath(), ...(config.env ?? {}) },
        cwd: config.cwd ?? this.cwd,
      });
    }
    if ("url" in config && typeof config.url === "string") {
      const url = config.url;
      return new StreamableHttpTransport({
        url,
        ...(config.headers ? { headers: config.headers } : {}),
        authProvider: createMcpAuthProvider({
          serverUrl: url,
          store: this.oauthStore(state.name, url),
          clientName: CLIENT_NAME,
          settings: () => oauthSettings(state.config),
          onChallenge: (challenge) => {
            state.challenge = challenge;
          },
        }),
      });
    }
    throw new Error("Unsupported MCP server transport configuration.");
  }

  private rebuildToolsForServer(state: ManagedMcpServerState): void {
    // Clear previous tools from this server
    for (const [toolName, serverName] of this.toolToServer.entries()) {
      if (serverName === state.name) {
        this.toolToServer.delete(toolName);
        this.registeredTools.delete(toolName);
      }
    }

    for (const mcpTool of state.tools) {
      const fullName = createMcpToolName(state.name, mcpTool.name);
      const normalizedSchema = normalizeMcpInputSchema(mcpTool.inputSchema);
      const def = defineTool({
        name: fullName,
        label: `${state.name}:${mcpTool.name}`,
        description:
          mcpTool.description ||
          `MCP tool ${mcpTool.name} on server ${state.name}.`,
        parameters: normalizedSchema as unknown as ReturnType<
          typeof Type.Object
        >,
        execute: async (_id, params, signal) => {
          if (!state.client || !state.connected) {
            throw new Error(`MCP server '${state.name}' is not connected.`);
          }
          const callResult = await state.client.callTool(
            mcpTool.name,
            (params ?? {}) as Record<string, unknown>,
            signal ? { signal } : undefined,
          );
          const llmBlocks = toLlmContent(callResult);
          const limited = await limitMcpContent(llmBlocks);
          const content = limited.content.map((part) => {
            if (part.type === "image") {
              return {
                type: "image" as const,
                data: part.data,
                mimeType: part.mimeType,
              };
            }
            return { type: "text" as const, text: part.text };
          });
          return {
            content: content.length
              ? content
              : [{ type: "text" as const, text: "(empty MCP result)" }],
            isError: Boolean(callResult.isError),
            details: { server: state.name, tool: mcpTool.name },
          };
        },
      });
      this.registeredTools.set(fullName, def);
      this.toolToServer.set(fullName, state.name);
    }
  }

  /** Lightweight native replacement for Pi's `tool_search` extension. */
  private createToolSearchTool(): RookToolDefinition {
    return defineTool({
      name: "tool_search",
      label: "Search MCP tools",
      description:
        "Search registered MCP tools by keyword to inspect their names and descriptions.",
      parameters: Type.Object({
        query: Type.String({ minLength: 1, maxLength: 200 }),
      }),
      execute: async (_id, params) => {
        const terms = params.query.toLowerCase().split(/\s+/).filter(Boolean);
        const matches = [...this.registeredTools.values()]
          .filter((tool) => {
            const hay = `${tool.name} ${tool.description}`.toLowerCase();
            return terms.every((term) => hay.includes(term));
          })
          .slice(0, 20)
          .map((tool) => ({
            name: tool.name,
            description: tool.description.slice(0, 240),
          }));
        return {
          content: [{ type: "text", text: JSON.stringify(matches, null, 2) }],
        };
      },
    });
  }
}

function statusOf(state: ManagedMcpServerState): McpServerStatus["state"] {
  if (state.connected) return "connected";
  if (state.error) return "error";
  if (state.needsAuth) return "needs-auth";
  if (!state.enabled) return "disabled";
  return "disconnected";
}

function isHttpConfig(config: McpServerConfig): boolean {
  return "url" in config && typeof config.url === "string";
}

function httpUrl(config: McpServerConfig): string {
  if ("url" in config && typeof config.url === "string") return config.url;
  throw new Error("Sign-in applies only to HTTP MCP servers.");
}

function oauthSettings(config: McpServerConfig): McpOAuthSettings {
  const oauth = "oauth" in config ? config.oauth : undefined;
  if (!oauth) return {};
  const { authServerMetadataUrl, ...rest } = oauth;
  return {
    ...rest,
    ...(authServerMetadataUrl
      ? { authServerMetadataUrl: new URL(authServerMetadataUrl) }
      : {}),
  };
}

/** GUI-launched apps inherit a minimal PATH, so add the usual tool locations for `npx`, `uvx`, and friends. */
function guiSafePath(): string {
  const home = homedir();
  const nvmBins = safeList(join(home, ".nvm", "versions", "node")).map(
    (version) => join(home, ".nvm", "versions", "node", version, "bin"),
  );
  const extra = [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    join(home, ".local", "bin"),
    join(home, ".cargo", "bin"),
    ...nvmBins,
  ];
  const existing = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  return [...new Set([...existing, ...extra])].join(delimiter);
}

function safeList(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`MCP connection timed out after ${ms / 1000}s.`)),
      ms,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function readMcpConfigFile(
  path: string,
): Promise<Record<string, unknown>> {
  try {
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as {
      mcpServers?: Record<string, unknown>;
    };
    if (
      parsed &&
      typeof parsed === "object" &&
      parsed.mcpServers &&
      typeof parsed.mcpServers === "object"
    ) {
      return parsed.mcpServers;
    }
    return {};
  } catch {
    return {};
  }
}
