import type {
  AgentGateway,
  ProviderAuthPrompt,
  PromptImage,
  SessionInfo,
} from "../pi/agent-gateway.js";
import {
  loadWorkspaceModelProviders,
  workspaceModelEndpoint,
} from "../pi/workspace-models.js";
import {
  MAX_IMAGE_BASE64_CHARS,
  MAX_IMAGE_BYTES,
  MAX_PROMPT_IMAGES,
  PROMPT_IMAGE_MIME_TYPES,
} from "../runtime/image-limits.js";

export type JsonObject = Record<string, unknown>;
export type RpcId = string | number;

/** Largest protocol frame: four base64-encoded 5 MiB prompt images plus text. */
export const MAX_LINE_BYTES = 28 * 1024 * 1024;

export function parsePromptImages(value: unknown): PromptImage[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_PROMPT_IMAGES) {
    throw new RpcError(
      -32602,
      `images must be an array of at most ${MAX_PROMPT_IMAGES} images.`,
    );
  }
  return value.map((item) => {
    if (
      !isObject(item) ||
      typeof item.data !== "string" ||
      typeof item.mimeType !== "string" ||
      !(PROMPT_IMAGE_MIME_TYPES as readonly string[]).includes(item.mimeType)
    ) {
      throw new RpcError(
        -32602,
        "Each image needs base64 data and a PNG, JPEG, GIF, or WebP mimeType.",
      );
    }
    if (
      item.data.length === 0 ||
      item.data.length > MAX_IMAGE_BASE64_CHARS ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(item.data)
    ) {
      throw new RpcError(
        -32602,
        `Each image must be valid base64 and at most ${MAX_IMAGE_BYTES / (1024 * 1024)} MiB.`,
      );
    }
    return { data: item.data, mimeType: item.mimeType };
  });
}

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

export function asRpcError(error: unknown): RpcError {
  return error instanceof RpcError
    ? error
    : new RpcError(-32020, errorMessage(error));
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function redactAuthError(
  error: unknown,
  secrets: string[] = [],
): string {
  const message = errorMessage(error);
  return secrets
    .reduce(
      (safe, secret) => (secret ? safe.replaceAll(secret, "[redacted]") : safe),
      message,
    )
    .replace(
      /(?:sk-[A-Za-z0-9_-]{12,}|Bearer\s+\S+|[A-Za-z0-9_-]{32,})/gi,
      "[redacted]",
    );
}

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isRpcId(value: unknown): value is RpcId {
  return (
    typeof value === "string" ||
    (typeof value === "number" && Number.isSafeInteger(value))
  );
}

export function boundedInteger(
  value: unknown,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  if (value === undefined) return fallback;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < minimum ||
    value > maximum
  )
    throw new RpcError(
      -32602,
      `Expected an integer from ${minimum} to ${maximum}.`,
    );
  return value;
}

export function sessionSummary(session: SessionInfo): JsonObject {
  return {
    id: session.id,
    name: session.name ?? null,
    created: session.created.toISOString(),
    modified: session.modified.toISOString(),
    messageCount: session.messageCount,
    firstMessage: session.firstMessage.slice(0, 500),
  };
}

export function publicAuthPrompt(prompt: ProviderAuthPrompt): JsonObject {
  if (prompt.type === "select")
    return {
      type: prompt.type,
      message: prompt.message,
      options: prompt.options,
    };
  return {
    type: prompt.type,
    message: prompt.message,
    ...(prompt.placeholder ? { placeholder: prompt.placeholder } : {}),
  };
}

export function modelProviderState(
  providerId: string,
  providerRecords: ReturnType<AgentGateway["listProviders"]>,
  workspaceProviders: Awaited<ReturnType<typeof loadWorkspaceModelProviders>>,
): JsonObject {
  const workspaceProvider = workspaceProviders[providerId];
  const missingEnvironmentVariables = [
    workspaceProvider?.apiKey,
    ...((workspaceProvider?.models ?? []) as Array<{ apiKey?: string }>).map(
      (model) => model.apiKey,
    ),
  ]
    .filter((key): key is string => Boolean(key?.startsWith("$")))
    .map((key) => key.slice(1))
    .filter((name) => !process.env[name]);
  return {
    configured: workspaceProvider
      ? missingEnvironmentVariables.length === 0
      : Boolean(
          providerRecords.find((provider) => provider.id === providerId)
            ?.configured,
        ),
    ...(missingEnvironmentVariables.length
      ? {
          missingEnvironmentVariables: [
            ...new Set(missingEnvironmentVariables),
          ],
        }
      : {}),
  };
}

export async function listModelRecords(
  gateway: AgentGateway,
  providers: Awaited<ReturnType<typeof loadWorkspaceModelProviders>>,
): Promise<JsonObject[]> {
  const providerRecords = gateway.listProviders();
  return (await gateway.listModels()).map((model) => ({
    ...model,
    ...modelProviderState(model.provider, providerRecords, providers),
    ...(providers[model.provider]
      ? {
          source: "workspace",
          endpoint:
            workspaceModelEndpoint(providers[model.provider]!, model.id) ??
            null,
        }
      : { source: "provider" }),
  }));
}
