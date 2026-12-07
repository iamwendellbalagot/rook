import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  cleanupSessionResources,
  createProvider,
  defaultProviderAuthContext,
  envApiKeyAuth,
  isContextOverflow,
  isRetryableAssistantError,
  type Api,
  type AssistantMessage as PiAssistantMessage,
  type AuthInteraction,
  type AuthType,
  type Context as PiContext,
  type Credential,
  type CredentialInfo,
  type CredentialStore,
  type Message as PiMessage,
  type Model,
  type ModelThinkingLevel,
  type MutableModels,
  type ProviderStreams,
  type Tool as PiTool,
} from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import type {
  AssistantContentPart,
  AssistantMessage,
  LlmStreamChunk,
  LlmStreamRequest,
  RookLlmProviderAdapter,
  RookMessage,
  RookModelDescriptor,
  ThinkingLevel,
} from "./llm-types.js";
import type { ModelRegistryLike, ProviderRegistrationConfig } from "./types.js";
import type {
  ProviderAuthInteraction,
  ProviderAuthMethod,
  ProviderAuthType,
  ProviderInfo,
} from "../pi/agent-gateway.js";
import { getAgentDir } from "./paths.js";
import { ROOK_PACKAGE_VERSION } from "../version.js";

/**
 * Isolated `@earendil-works/pi-ai` adapter.
 *
 * This is the ONLY runtime module that imports `@earendil-works/pi-ai`.
 * When Rook replaces `pi-ai` in the future, only this file needs to be swapped.
 */

const VALID_CUSTOM_APIS: Record<string, () => ProviderStreams> = {
  "openai-completions": () => openAICompletionsApi(),
  "openai-responses": () => openAIResponsesApi(),
  "anthropic-messages": () => anthropicMessagesApi(),
  "google-generative-ai": () => googleGenerativeAIApi(),
};

/**
 * File-backed CredentialStore reading/writing `~/.pi/agent/auth.json`
 * atomically with in-process serialization (compatible with Laplace).
 */
export class FileCredentialStore implements CredentialStore {
  private queue: Promise<void> = Promise.resolve();
  private cache:
    | {
        ino: number;
        mtimeMs: number;
        size: number;
        doc: Record<string, Credential>;
      }
    | undefined;

  constructor(private readonly filePath: string) {}

  /**
   * Parsed `auth.json`, reused while the file identity (inode, mtime, size) is
   * unchanged. Writes always go through a rename, so inode changes on every save.
   * Writers pass `fresh` to bypass the cache.
   */
  private async readDoc(fresh = false): Promise<Record<string, Credential>> {
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(this.filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        this.cache = undefined;
        return {};
      }
      throw error;
    }
    const cached = this.cache;
    if (
      !fresh &&
      cached &&
      cached.ino === info.ino &&
      cached.mtimeMs === info.mtimeMs &&
      cached.size === info.size
    ) {
      return cached.doc;
    }
    const raw = await readFile(this.filePath, "utf8");
    // Malformed credentials must fail loudly; treating them as empty would let a write clobber them.
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
    const doc: Record<string, Credential> =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, Credential>)
        : {};
    this.cache = {
      ino: info.ino,
      mtimeMs: info.mtimeMs,
      size: info.size,
      doc,
    };
    return doc;
  }

  private async writeDoc(doc: Record<string, Credential>): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${randomUUID()}.tmp`;
    await writeFile(tmp, `${JSON.stringify(doc, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await rename(tmp, this.filePath);
    this.cache = undefined;
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async read(providerId: string): Promise<Credential | undefined> {
    const doc = await this.readDoc();
    return doc[providerId] ? structuredClone(doc[providerId]) : undefined;
  }

  async list(): Promise<readonly CredentialInfo[]> {
    const doc = await this.readDoc();
    return Object.entries(doc).map(([providerId, cred]) => ({
      providerId,
      type: cred.type,
    }));
  }

  async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
  ): Promise<Credential | undefined> {
    return this.serialize(async () => {
      const doc = await this.readDoc(true);
      const current = doc[providerId];
      const next = await fn(current);
      if (next !== undefined) {
        doc[providerId] = next;
        await this.writeDoc(doc);
      }
      return doc[providerId];
    });
  }

  async delete(providerId: string): Promise<void> {
    await this.serialize(async () => {
      const doc = await this.readDoc(true);
      if (providerId in doc) {
        delete doc[providerId];
        await this.writeDoc(doc);
      }
    });
  }
}

export class PiAiRuntimeAdapter
  implements RookLlmProviderAdapter, ModelRegistryLike
{
  private readonly models: MutableModels;
  private readonly credentials: FileCredentialStore;
  private readonly agentDir: string;
  private readonly customProviderIds = new Set<string>();
  private readonly configuredCache = new Map<string, boolean>();

  constructor(options: { agentDir?: string } = {}) {
    this.agentDir = options.agentDir ?? getAgentDir();
    this.credentials = new FileCredentialStore(
      join(this.agentDir, "auth.json"),
    );
    this.models = builtinModels({
      credentials: this.credentials,
      authContext: defaultProviderAuthContext(),
      identity: {
        userAgent: {
          custom: `rook-agent/${ROOK_PACKAGE_VERSION}`,
        },
        attribution: null,
      },
    });
  }

  async init(): Promise<void> {
    await this.loadGlobalCustomProviders();
    await this.refreshAuthCache();
  }

  async loadGlobalCustomProviders(): Promise<void> {
    const modelsPath = join(this.agentDir, "models.json");
    let raw: string;
    try {
      raw = await readFile(modelsPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
      return;
    }
    try {
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as {
        providers?: Record<string, ProviderRegistrationConfig>;
      };
      if (!parsed?.providers || typeof parsed.providers !== "object") return;
      for (const [providerId, config] of Object.entries(parsed.providers)) {
        if (!providerId.trim() || !config || typeof config !== "object")
          continue;
        this.registerProvider(providerId, config);
      }
    } catch {
      // Malformed global models.json is surfaced by Laplace/diagnostics; do not crash startup.
    }
  }

  async refreshAuthCache(): Promise<void> {
    const providers = this.models.getProviders();
    await Promise.all(
      providers.map(async (provider) => {
        try {
          const check = await this.models.checkAuth(provider.id);
          this.configuredCache.set(provider.id, Boolean(check));
        } catch {
          this.configuredCache.set(provider.id, false);
        }
      }),
    );
  }

  /** Frees provider-side continuation state (message threads, pooled sockets) for a finished session. */
  releaseSession(sessionId: string): void {
    cleanupSessionResources(sessionId);
  }

  async refresh(providerIds?: string[]): Promise<void> {
    await this.loadGlobalCustomProviders();
    await this.models.refresh(
      providerIds
        ? { providers: providerIds, allowNetwork: true }
        : { allowNetwork: true },
    );
    await this.refreshAuthCache();
  }

  registerProvider(
    providerId: string,
    config: ProviderRegistrationConfig,
  ): void {
    const apiName = (config.api ??
      config.models?.[0]?.api ??
      "openai-completions") as Api;
    const apiFactory =
      VALID_CUSTOM_APIS[apiName] ?? VALID_CUSTOM_APIS["openai-completions"]!;
    const rawModels = config.models ?? [];
    const mappedModels: Model<Api>[] = rawModels.map((m) => ({
      id: m.id,
      name: m.name || m.id,
      api: (m.api ?? apiName) as Api,
      provider: providerId,
      baseUrl: m.baseUrl ?? config.baseUrl ?? "",
      reasoning: Boolean(m.reasoning),
      input: m.input?.length ? m.input : ["text"],
      cost: m.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: m.contextWindow || 128_000,
      maxTokens: m.maxTokens || 16_384,
    }));

    const normalizedApiKey = config.apiKey?.startsWith("$")
      ? config.apiKey.slice(1)
      : config.apiKey;
    const envVars =
      normalizedApiKey && /^[A-Z][A-Z0-9_]*$/.test(normalizedApiKey)
        ? [normalizedApiKey]
        : [];
    const literalApiKey =
      config.apiKey && !envVars.length ? config.apiKey : undefined;

    const provider = createProvider({
      id: providerId,
      name: config.name ?? providerId,
      ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
      ...(config.headers ? { headers: config.headers } : {}),
      auth: {
        apiKey: literalApiKey
          ? {
              name: `${config.name ?? providerId} API key`,
              resolve: async ({ credential }) => {
                const key =
                  credential?.type === "api_key" && credential.key
                    ? credential.key
                    : literalApiKey;
                return {
                  auth: { apiKey: key },
                  source: credential ? "stored credential" : "models.json",
                };
              },
            }
          : envApiKeyAuth(`${config.name ?? providerId} API key`, envVars),
      },
      models: mappedModels,
      api: apiFactory(),
    });

    this.models.setProvider(provider);
    this.customProviderIds.add(providerId);
  }

  unregisterProvider(providerId: string): void {
    this.models.deleteProvider(providerId);
    this.customProviderIds.delete(providerId);
    this.configuredCache.delete(providerId);
  }

  getProviders(): ProviderInfo[] {
    return this.models.getProviders().map((provider) => {
      const authMethods: ProviderAuthMethod[] = [];
      if (provider.auth.oauth) {
        authMethods.push({
          type: "oauth",
          name: provider.auth.oauth.name,
          ...(provider.auth.oauth.isSubscription !== undefined
            ? { isSubscription: provider.auth.oauth.isSubscription }
            : {}),
          ...(provider.auth.oauth.loginLabel
            ? { loginLabel: provider.auth.oauth.loginLabel }
            : {}),
        });
      }
      if (provider.auth.apiKey) {
        authMethods.push({
          type: "api_key",
          name: provider.auth.apiKey.name,
        });
      }
      return {
        id: provider.id,
        name: provider.name,
        configured: this.configuredCache.get(provider.id) ?? false,
        authMethods,
      };
    });
  }

  async isProviderConfigured(providerId: string): Promise<boolean> {
    try {
      const check = await this.models.checkAuth(providerId);
      const configured = Boolean(check);
      this.configuredCache.set(providerId, configured);
      return configured;
    } catch {
      return false;
    }
  }

  async login(
    providerId: string,
    authType: ProviderAuthType,
    interaction: ProviderAuthInteraction,
    signal?: AbortSignal,
  ): Promise<void> {
    const piInteraction: AuthInteraction = {
      signal: signal ?? interaction.signal,
      prompt: async (prompt) => {
        if (prompt.type === "select") {
          return interaction.prompt({
            type: "select",
            message: prompt.message,
            options: prompt.options.map((opt) => ({
              id: opt.id,
              label: opt.label,
              ...(opt.description ? { description: opt.description } : {}),
            })),
            ...(signal ? { signal } : {}),
          });
        }
        return interaction.prompt({
          type: prompt.type,
          message: prompt.message,
          ...(prompt.placeholder ? { placeholder: prompt.placeholder } : {}),
          ...(signal ? { signal } : {}),
        });
      },
      notify: (event) => {
        if (event.type === "info") {
          interaction.notify({
            type: "info",
            message: event.message,
            ...(event.links ? { links: [...event.links] } : {}),
          });
        } else if (event.type === "auth_url") {
          interaction.notify({
            type: "auth_url",
            url: event.url,
            ...(event.instructions ? { instructions: event.instructions } : {}),
          });
        } else if (event.type === "device_code") {
          interaction.notify({
            type: "device_code",
            userCode: event.userCode,
            verificationUri: event.verificationUri,
            ...(event.openBrowserOnConfirm !== undefined
              ? { openBrowserOnConfirm: event.openBrowserOnConfirm }
              : {}),
            ...(event.copyCodeOnConfirm !== undefined
              ? { copyCodeOnConfirm: event.copyCodeOnConfirm }
              : {}),
          });
        } else if (event.type === "progress") {
          interaction.notify({ type: "progress", message: event.message });
        }
      },
    };
    await this.models.login(providerId, authType as AuthType, piInteraction);
    await this.refresh([providerId]);
  }

  async logout(providerId: string): Promise<void> {
    await this.models.logout(providerId);
    this.configuredCache.set(providerId, false);
    await this.refreshAuthCache();
  }

  getModels(providerId?: string): RookModelDescriptor[] {
    return this.models
      .getModels(providerId)
      .map((model) => toRookModelDescriptor(model));
  }

  async getAvailableModels(
    providerId?: string,
  ): Promise<RookModelDescriptor[]> {
    const available = await this.models.getAvailable(providerId);
    return available.map((model) => toRookModelDescriptor(model));
  }

  getModel(
    providerId: string,
    modelId: string,
  ): RookModelDescriptor | undefined {
    const model = this.models.getModel(providerId, modelId);
    return model ? toRookModelDescriptor(model) : undefined;
  }

  async *stream(request: LlmStreamRequest): AsyncIterable<LlmStreamChunk> {
    const piModel = this.models.getModel(
      request.model.provider,
      request.model.id,
    );
    if (!piModel) {
      yield {
        type: "error",
        message: {
          role: "assistant",
          content: [],
          provider: request.model.provider,
          model: request.model.id,
          stopReason: "error",
          errorMessage: `Model not found: ${request.model.provider}/${request.model.id}`,
          timestamp: Date.now(),
        },
      };
      return;
    }

    const context: PiContext = {
      systemPrompt: request.systemPrompt,
      messages: toPiMessages(request.messages),
      tools: request.tools.map(
        (t): PiTool => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters as PiTool["parameters"],
        }),
      ),
    };

    const reasoning = toPiThinkingLevel(request.thinkingLevel);
    const streamOptions: Record<string, unknown> = {};
    if (reasoning !== undefined) streamOptions.reasoning = reasoning;
    if (request.cacheRetention !== undefined) {
      streamOptions.cacheRetention = request.cacheRetention;
    }
    if (request.maxTokens !== undefined)
      streamOptions.maxTokens = request.maxTokens;
    if (request.sessionId !== undefined)
      streamOptions.sessionId = request.sessionId;
    if (request.signal !== undefined) streamOptions.signal = request.signal;
    const eventStream = this.models.streamSimple(
      piModel,
      context,
      streamOptions,
    );

    for await (const event of eventStream) {
      switch (event.type) {
        case "start":
          yield { type: "start" };
          break;
        case "text_delta":
          yield { type: "text_delta", delta: event.delta };
          break;
        case "thinking_delta":
          yield { type: "thinking_delta", delta: event.delta };
          break;
        case "toolcall_delta":
          yield {
            type: "tool_call_delta",
            id: String(event.contentIndex),
            argsDelta: event.delta,
          };
          break;
        case "done":
          yield {
            type: "done",
            message: fromPiAssistantMessage(event.message),
          };
          break;
        case "error":
          yield {
            type: "error",
            message: fromPiAssistantMessage(event.error),
          };
          break;
        default:
          break;
      }
    }
  }

  isContextOverflowError(
    message: AssistantMessage,
    contextWindow: number,
  ): boolean {
    const piMsg = {
      role: "assistant" as const,
      content: message.content as PiAssistantMessage["content"],
      api: (message.api ?? "openai-completions") as Api,
      provider: message.provider ?? "",
      model: message.model ?? "",
      usage: {
        input: message.usage?.input ?? 0,
        output: message.usage?.output ?? 0,
        cacheRead: message.usage?.cacheRead ?? 0,
        cacheWrite: message.usage?.cacheWrite ?? 0,
        totalTokens: message.usage?.totalTokens ?? 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: message.stopReason,
      ...(message.errorMessage ? { errorMessage: message.errorMessage } : {}),
      timestamp: message.timestamp,
    };
    return isContextOverflow(piMsg, contextWindow);
  }

  isRetryableError(error: unknown): boolean {
    const message =
      error instanceof Error ? error.message : String(error ?? "");
    return isRetryableAssistantError({
      role: "assistant",
      content: [],
      api: "openai-completions",
      provider: "",
      model: "",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "error",
      errorMessage: message,
      timestamp: Date.now(),
    });
  }
}

function toRookModelDescriptor(model: Model<Api>): RookModelDescriptor {
  return {
    provider: model.provider,
    id: model.id,
    name: model.name,
    api: model.api,
    ...(model.baseUrl ? { baseUrl: model.baseUrl } : {}),
    reasoning: Boolean(model.reasoning),
    input: [...model.input],
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    ...(model.cost ? { cost: { ...model.cost } } : {}),
  };
}

function toPiThinkingLevel(
  level: ThinkingLevel | undefined,
): ModelThinkingLevel | undefined {
  if (!level || level === "off") return undefined;
  return level as ModelThinkingLevel;
}

export function toPiMessages(messages: RookMessage[]): PiMessage[] {
  const result: PiMessage[] = [];
  for (const msg of messages) {
    if (msg.role === "user") {
      result.push({
        role: "user",
        content: msg.content,
        timestamp: msg.timestamp,
      });
    } else if (msg.role === "custom") {
      // Custom injected context (memory, instructions, task state, completion guard)
      // becomes a user-role context message for the provider.
      result.push({
        role: "user",
        content: msg.content,
        timestamp: msg.timestamp,
      });
    } else if (msg.role === "assistant") {
      result.push({
        role: "assistant",
        content: msg.content.map(
          toPiAssistantPart,
        ) as PiAssistantMessage["content"],
        api: (msg.api ?? "openai-completions") as Api,
        provider: msg.provider ?? "",
        model: msg.model ?? "",
        ...(msg.providerThinkingLevel
          ? { providerThinkingLevel: msg.providerThinkingLevel }
          : {}),
        usage: {
          input: msg.usage?.input ?? 0,
          output: msg.usage?.output ?? 0,
          cacheRead: msg.usage?.cacheRead ?? 0,
          cacheWrite: msg.usage?.cacheWrite ?? 0,
          totalTokens: msg.usage?.totalTokens ?? 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: msg.stopReason,
        ...(msg.errorMessage ? { errorMessage: msg.errorMessage } : {}),
        timestamp: msg.timestamp,
      });
    } else if (msg.role === "toolResult") {
      result.push({
        role: "toolResult",
        toolCallId: msg.toolCallId,
        toolName: msg.toolName,
        content: msg.content,
        details: msg.details ?? {},
        isError: msg.isError,
        timestamp: msg.timestamp,
      } as PiMessage);
    }
  }
  return result;
}

function toPiAssistantPart(part: AssistantContentPart): PiAssistantPart {
  if (part.type === "text") {
    return {
      type: "text",
      text: part.text,
      ...(part.textSignature ? { textSignature: part.textSignature } : {}),
    };
  }
  if (part.type === "thinking") {
    const thinkingSignature = part.thinkingSignature ?? part.signature;
    return {
      type: "thinking",
      thinking: part.thinking,
      ...(thinkingSignature ? { thinkingSignature } : {}),
      ...(part.redacted ? { redacted: true } : {}),
    };
  }
  return {
    type: "toolCall",
    id: part.id,
    name: part.name,
    arguments: part.arguments as ToolCallPiArguments,
    ...(part.thoughtSignature
      ? { thoughtSignature: part.thoughtSignature }
      : {}),
    ...(part.namespace !== undefined ? { namespace: part.namespace } : {}),
  };
}

type PiAssistantPart = PiAssistantMessage["content"][number];
type ToolCallPiArguments = Extract<
  PiAssistantPart,
  { type: "toolCall" }
>["arguments"];

export function fromPiAssistantMessage(
  msg: PiAssistantMessage,
): AssistantMessage {
  const content: AssistantContentPart[] = [];
  for (const part of msg.content) {
    if (part.type === "text") {
      content.push({
        type: "text",
        text: part.text,
        ...(part.textSignature ? { textSignature: part.textSignature } : {}),
      });
    } else if (part.type === "thinking") {
      content.push({
        type: "thinking",
        thinking: part.thinking,
        ...(part.thinkingSignature
          ? { thinkingSignature: part.thinkingSignature }
          : {}),
        ...(part.redacted ? { redacted: true } : {}),
      });
    } else if (part.type === "toolCall") {
      content.push({
        type: "toolCall",
        id: part.id,
        name: part.name,
        arguments: part.arguments ?? {},
        ...(part.thoughtSignature
          ? { thoughtSignature: part.thoughtSignature }
          : {}),
        ...(part.namespace !== undefined ? { namespace: part.namespace } : {}),
      });
    }
  }

  const providerThinkingLevel = (msg as { providerThinkingLevel?: unknown })
    .providerThinkingLevel;
  return {
    role: "assistant",
    content,
    provider: msg.provider,
    model: msg.model,
    api: msg.api,
    ...(typeof providerThinkingLevel === "string"
      ? { providerThinkingLevel }
      : {}),
    ...(msg.usage
      ? {
          usage: {
            input: msg.usage.input,
            output: msg.usage.output,
            cacheRead: msg.usage.cacheRead,
            cacheWrite: msg.usage.cacheWrite,
            totalTokens: msg.usage.totalTokens,
          },
        }
      : {}),
    stopReason: msg.stopReason === "pending" ? "stop" : msg.stopReason,
    ...(msg.errorMessage ? { errorMessage: msg.errorMessage } : {}),
    timestamp: msg.timestamp,
  };
}
