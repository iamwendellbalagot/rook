import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import type {
  McpOAuthServerStore,
  McpOAuthState,
} from "@earendil-works/pi-mcp/oauth";

type StoredStates = Record<string, McpOAuthState>;

export interface McpOAuthFileStore extends McpOAuthServerStore {
  /** Forgets the access and refresh tokens; the registered client stays. */
  clearTokens(): void;
}

/**
 * OAuth state of one MCP server in pi's `mcp-auth.json`, keyed `mcp__<server>|<url>`, so sign-in
 * made in pi or Rook is reused. Other entries are preserved on write.
 */
export function createMcpOAuthFileStore(
  filePath: string,
  serverName: string,
  serverUrl: string,
): McpOAuthFileStore {
  const key = `mcp__${serverName}|${serverUrl}`;
  let refreshQueue: Promise<unknown> = Promise.resolve();
  return {
    load: () => {
      try {
        return readStates(filePath)[key];
      } catch {
        return undefined;
      }
    },
    save: (state) => {
      const states = readStates(filePath);
      states[key] = state;
      writeStates(filePath, states);
    },
    clearTokens: () => {
      const states = readStates(filePath);
      const current = states[key];
      if (!current) return;
      const next: McpOAuthState = { ...current };
      delete next.tokens;
      delete next.tokensExpireAt;
      states[key] = next;
      writeStates(filePath, states);
    },
    withRefreshLock: <T>(fn: () => Promise<T>): Promise<T> => {
      const run = refreshQueue.then(fn);
      refreshQueue = run.catch(() => undefined);
      return run;
    },
  };
}

/** Throws on an unreadable file so a save never overwrites entries it could not parse. */
function readStates(filePath: string): StoredStates {
  if (!existsSync(filePath)) return {};
  const parsed: unknown = JSON.parse(
    readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""),
  );
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${filePath} must contain a JSON object.`);
  }
  return parsed as StoredStates;
}

function writeStates(filePath: string, states: StoredStates): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(states, null, 2)}\n`, {
    mode: 0o600,
  });
  renameSync(temporary, filePath);
}
