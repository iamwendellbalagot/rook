import { readFile } from "node:fs/promises";
import { join } from "node:path";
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
import { Type } from "typebox";
import { defineTool, type RookToolDefinition } from "./types.js";
import { CONFIG_DIR_NAME, getAgentDir } from "./paths.js";
import { ROOK_PACKAGE_VERSION } from "../version.js";

export interface ManagedMcpServerState {
  name: string;
  scope: "global" | "project";
  config: McpServerConfig;
  enabled: boolean;
  connected: boolean;
  error?: string;
  client?: McpClient | undefined;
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

  constructor(
    private readonly cwd: string,
    private readonly options: {
      agentDir?: string;
      trustProject?: boolean;
      enabled?: boolean;
    } = {},
  ) {}

  async reloadConfigs(): Promise<void> {
    if (this.options.enabled === false) return;
    const globalPath = join(this.options.agentDir ?? getAgentDir(), "mcp.json");
    const projectPath = join(this.cwd, CONFIG_DIR_NAME, "mcp.json");

    const globalServers = await readMcpConfigFile(globalPath);
    const projectServers = this.options.trustProject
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

    // Disconnect servers removed from config.
    for (const [name, state] of this.servers.entries()) {
      if (!merged.has(name)) {
        await this.disconnectServer(name);
        this.servers.delete(name);
      } else if (state.connected) {
        // Keep existing connected server unless explicitly reconnected.
      }
    }

    for (const [name, { scope, raw }] of merged.entries()) {
      const existing = this.servers.get(name);
      const validated = validateMcpServerConfig(name, raw);
      if (validated.kind === "invalid") {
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
      if (existing) {
        existing.scope = scope;
        existing.config = validated.config;
        existing.enabled = validated.config.enabled !== false;
      } else {
        this.servers.set(name, {
          name,
          scope,
          config: validated.config,
          enabled: validated.config.enabled !== false,
          connected: false,
          tools: [],
        });
      }
    }
  }

  async connectServer(name: string): Promise<void> {
    const state = this.servers.get(name);
    if (!state) throw new Error(`Unknown MCP server: ${name}`);
    if (!state.enabled) throw new Error(`MCP server '${name}' is disabled.`);
    if (state.connected && state.client) return;

    const transport = createTransport(state.config, this.cwd);
    const client = new McpClient({
      name: "rook-agent",
      version: ROOK_PACKAGE_VERSION,
    });

    try {
      await client.connect(transport);
      const listed = await client.listTools();
      state.client = client;
      state.connected = true;
      delete state.error;
      state.tools = listed;
      this.rebuildToolsForServer(state);
    } catch (error) {
      state.connected = false;
      state.error = error instanceof Error ? error.message : String(error);
      try {
        await client.close();
      } catch {
        // ignore
      }
      throw error;
    }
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
      await this.disconnectServer(name);
    }
  }

  getServerStates(): readonly ManagedMcpServerState[] {
    return [...this.servers.values()];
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
          mcpTool.description || `MCP tool ${mcpTool.name} on server ${state.name}.`,
        parameters: normalizedSchema as unknown as ReturnType<typeof Type.Object>,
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
        const terms = params.query
          .toLowerCase()
          .split(/\s+/)
          .filter(Boolean);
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

function createTransport(config: McpServerConfig, cwd: string) {
  if ("command" in config && typeof config.command === "string") {
    return new StdioTransport({
      command: config.command,
      ...(config.args ? { args: config.args } : {}),
      ...(config.env ? { env: config.env } : {}),
      cwd: config.cwd ?? cwd,
    });
  }
  if ("url" in config && typeof config.url === "string") {
    return new StreamableHttpTransport({
      url: config.url,
      ...(config.headers ? { headers: config.headers } : {}),
    });
  }
  throw new Error("Unsupported MCP server transport configuration.");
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
