import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { RookMessage, TextPart } from "./llm-types.js";
import type {
  SessionBranchReader,
  SessionCompactionEntry,
  SessionCustomEntry,
  SessionCustomMessageEntry,
  SessionEntry,
  SessionMessageEntry,
  SessionModelChangeEntry,
  SessionThinkingChangeEntry,
} from "./types.js";
import type {
  ForkPoint,
  SessionInfo,
  SessionMessage,
} from "../pi/agent-gateway.js";
import { getDefaultSessionsDir } from "./paths.js";

const SESSION_FORMAT_VERSION = 3;

/** Session summaries keyed by file path; reused while the file's mtime and size are unchanged. */
const sessionSummaryCache = new Map<
  string,
  { mtimeMs: number; size: number; info: SessionInfo }
>();

interface SessionHeader {
  type: "session";
  version: number;
  id: string;
  timestamp: string;
  cwd: string;
  parentSession?: string;
}

/**
 * Native Rook append-only JSONL session store.
 *
 * Replaces Pi's `SessionManager` while remaining read-compatible with existing
 * Pi JSONL session files on `/resume` and supporting tree branching, `/fork`,
 * `/undo`, and Rook-aware compaction.
 */
export class RookSessionStore implements SessionBranchReader {
  private readonly entriesById = new Map<string, SessionEntry>();
  private readonly orderedEntries: SessionEntry[] = [];
  private leafId: string | null = null;
  private header: SessionHeader;
  private filePath: string | undefined;
  private persistedHeader = false;

  private constructor(
    private readonly cwd: string,
    private readonly sessionDir: string | undefined,
    private readonly persist: boolean,
    header: SessionHeader,
    filePath?: string,
  ) {
    this.header = header;
    this.filePath = filePath;
  }

  static create(cwd: string, sessionDir?: string): RookSessionStore {
    const dir = sessionDir ?? encodeSessionDir(cwd);
    const id = randomUUID();
    const now = new Date().toISOString();
    const fileStamp = now.replace(/[:.]/g, "-");
    const filePath = join(dir, `${fileStamp}_${id}.jsonl`);
    return new RookSessionStore(
      cwd,
      dir,
      true,
      {
        type: "session",
        version: SESSION_FORMAT_VERSION,
        id,
        timestamp: now,
        cwd,
      },
      filePath,
    );
  }

  static inMemory(cwd: string): RookSessionStore {
    const id = randomUUID();
    return new RookSessionStore(cwd, undefined, false, {
      type: "session",
      version: SESSION_FORMAT_VERSION,
      id,
      timestamp: new Date().toISOString(),
      cwd,
    });
  }

  static open(filePath: string, cwd?: string): RookSessionStore {
    const raw = readFileSync(filePath, "utf8");
    const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
    let header: SessionHeader = {
      type: "session",
      version: SESSION_FORMAT_VERSION,
      id: basename(filePath, ".jsonl"),
      timestamp: new Date().toISOString(),
      cwd: cwd ?? process.cwd(),
    };
    const parsedEntries: SessionEntry[] = [];

    for (const line of lines) {
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (obj.type === "session" && typeof obj.id === "string") {
        header = {
          type: "session",
          version: typeof obj.version === "number" ? obj.version : 1,
          id: obj.id,
          timestamp:
            typeof obj.timestamp === "string"
              ? obj.timestamp
              : new Date().toISOString(),
          cwd: typeof obj.cwd === "string" ? obj.cwd : (cwd ?? process.cwd()),
          ...(typeof obj.parentSession === "string"
            ? { parentSession: obj.parentSession }
            : {}),
        };
        continue;
      }
      const entry = normalizeSessionEntry(obj);
      if (entry) parsedEntries.push(entry);
    }

    const store = new RookSessionStore(
      header.cwd,
      resolve(filePath, ".."),
      true,
      header,
      filePath,
    );
    store.persistedHeader = true;
    for (const entry of parsedEntries) {
      store.entriesById.set(entry.id, entry);
      store.orderedEntries.push(entry);
      store.leafId = entry.id;
    }
    return store;
  }

  static listSessions(cwd: string, sessionDir?: string): SessionInfo[] {
    const dir = sessionDir ?? encodeSessionDir(cwd);
    if (!existsSync(dir)) return [];

    let files: string[];
    try {
      files = readdirSync(dir)
        .filter((f) => f.endsWith(".jsonl"))
        .map((f) => join(dir, f));
    } catch {
      return [];
    }

    const sessions: SessionInfo[] = [];
    for (const path of files) {
      try {
        const stat = statSync(path);
        const cached = sessionSummaryCache.get(path);
        if (
          cached &&
          cached.mtimeMs === stat.mtimeMs &&
          cached.size === stat.size
        ) {
          sessions.push({ ...cached.info, modified: stat.mtime });
          continue;
        }
        const store = RookSessionStore.open(path, cwd);
        const branch = store.getBranch();
        const messages = branch.filter(
          (e): e is SessionMessageEntry =>
            e.type === "message" &&
            (e.message.role === "user" || e.message.role === "assistant"),
        );
        const firstUser = messages.find((m) => m.message.role === "user");
        const firstMessage = firstUser
          ? extractMessageText(firstUser.message).slice(0, 120)
          : "";
        const info: SessionInfo = {
          id: store.getSessionId(),
          path,
          ...(firstMessage ? { name: firstMessage } : {}),
          firstMessage,
          messageCount: messages.length,
          created: new Date(store.header.timestamp),
          modified: stat.mtime,
        };
        sessionSummaryCache.set(path, {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          info,
        });
        sessions.push(info);
      } catch {
        // Skip unreadable/corrupt session files
      }
    }

    sessions.sort((a, b) => b.modified.getTime() - a.modified.getTime());
    return sessions;
  }

  getSessionId(): string {
    return this.header.id;
  }

  getSessionFile(): string | undefined {
    return this.filePath;
  }

  getCwd(): string {
    return this.cwd;
  }

  getLeafId(): string | null {
    return this.leafId;
  }

  getBranch(fromId?: string | null): readonly SessionEntry[] {
    const target = fromId === undefined ? this.leafId : fromId;
    if (!target) return [];
    const chain: SessionEntry[] = [];
    const visited = new Set<string>();
    let currentId: string | null = target;
    while (currentId && !visited.has(currentId)) {
      visited.add(currentId);
      const entry = this.entriesById.get(currentId);
      if (!entry) break;
      chain.push(entry);
      currentId = entry.parentId;
    }
    chain.reverse();
    return chain;
  }

  /** Reconstruct active LLM conversation messages from the current branch, respecting compaction. */
  buildContextMessages(): RookMessage[] {
    const branch = this.getBranch();
    if (!branch.length) return [];

    let lastCompactionIndex = -1;
    for (let i = branch.length - 1; i >= 0; i--) {
      if (branch[i]?.type === "compaction") {
        lastCompactionIndex = i;
        break;
      }
    }

    const messages: RookMessage[] = [];
    let startIndex = 0;

    if (lastCompactionIndex !== -1) {
      const compaction = branch[lastCompactionIndex] as SessionCompactionEntry;
      messages.push({
        role: "custom",
        customType: "rook-compaction-summary",
        content: `[Compacted conversation summary]\n${compaction.summary}`,
        display: false,
        timestamp: Date.parse(compaction.timestamp) || Date.now(),
      });

      if (compaction.firstKeptEntryId) {
        const keptIdx = branch.findIndex(
          (e) => e.id === compaction.firstKeptEntryId,
        );
        startIndex = keptIdx !== -1 ? keptIdx : lastCompactionIndex + 1;
      } else {
        startIndex = lastCompactionIndex + 1;
      }
    }

    for (let i = startIndex; i < branch.length; i++) {
      const entry = branch[i];
      if (!entry) continue;
      if (entry.type === "message") {
        messages.push(entry.message);
      } else if (entry.type === "custom_message") {
        messages.push({
          role: "custom",
          customType: entry.customType,
          content: entry.content,
          ...(entry.display !== undefined ? { display: entry.display } : {}),
          ...(entry.details !== undefined ? { details: entry.details } : {}),
          timestamp: Date.parse(entry.timestamp) || Date.now(),
        });
      }
    }

    return messages;
  }

  /** Visible user/assistant text messages for UI resume/history views. */
  getVisibleMessages(): SessionMessage[] {
    const branch = this.getBranch();
    const out: SessionMessage[] = [];
    for (const entry of branch) {
      if (entry.type !== "message") continue;
      if (entry.message.role !== "user" && entry.message.role !== "assistant") {
        continue;
      }
      const text = extractMessageText(entry.message);
      if (!text) continue;
      out.push({ role: entry.message.role, text });
    }
    return out;
  }

  getForkPoints(): ForkPoint[] {
    const branch = this.getBranch();
    const points: ForkPoint[] = [];
    for (const entry of branch) {
      if (entry.type === "message" && entry.message.role === "user") {
        const text = extractMessageText(entry.message);
        if (text) points.push({ entryId: entry.id, text });
      }
    }
    return points;
  }

  /** Move the active leaf to the parent of `entryId` (forking before that user message). */
  forkBefore(entryId: string): { selectedText: string } {
    const target = this.entriesById.get(entryId);
    if (
      !target ||
      target.type !== "message" ||
      target.message.role !== "user"
    ) {
      throw new Error(`Fork point not found: ${entryId}`);
    }
    this.leafId = target.parentId;
    return { selectedText: extractMessageText(target.message) };
  }

  /** Undo the most recent user turn by moving the leaf to before the last user message. */
  undoLastTurn(): boolean {
    const branch = this.getBranch();
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i];
      if (entry?.type === "message" && entry.message.role === "user") {
        this.leafId = entry.parentId;
        return true;
      }
    }
    return false;
  }

  getLastModel(): { provider: string; modelId: string } | undefined {
    const branch = this.getBranch();
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i];
      if (entry?.type === "model_change") {
        return { provider: entry.provider, modelId: entry.modelId };
      }
    }
    return undefined;
  }

  getLastThinkingLevel(): string | undefined {
    const branch = this.getBranch();
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i];
      if (entry?.type === "thinking_level_change") {
        return entry.thinkingLevel;
      }
    }
    return undefined;
  }

  appendMessage(message: RookMessage): string {
    const entry: SessionMessageEntry = {
      type: "message",
      id: shortId(),
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
      message,
    };
    return this.appendEntry(entry);
  }

  appendCustomEntry(customType: string, data?: unknown): string {
    const entry: SessionCustomEntry = {
      type: "custom",
      id: shortId(),
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
      customType,
      ...(data !== undefined ? { data } : {}),
    };
    return this.appendEntry(entry);
  }

  appendCustomMessage(
    customType: string,
    content: string,
    options: { display?: boolean; details?: unknown } = {},
  ): string {
    const entry: SessionCustomMessageEntry = {
      type: "custom_message",
      id: shortId(),
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
      customType,
      content,
      ...(options.display !== undefined ? { display: options.display } : {}),
      ...(options.details !== undefined ? { details: options.details } : {}),
    };
    return this.appendEntry(entry);
  }

  appendCompaction(
    summary: string,
    options: {
      firstKeptEntryId?: string;
      tokensBefore?: number;
      details?: unknown;
    } = {},
  ): string {
    const entry: SessionCompactionEntry = {
      type: "compaction",
      id: shortId(),
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
      summary,
      ...(options.firstKeptEntryId
        ? { firstKeptEntryId: options.firstKeptEntryId }
        : {}),
      ...(options.tokensBefore !== undefined
        ? { tokensBefore: options.tokensBefore }
        : {}),
      ...(options.details !== undefined ? { details: options.details } : {}),
    };
    return this.appendEntry(entry);
  }

  appendModelChange(provider: string, modelId: string): string {
    const entry: SessionModelChangeEntry = {
      type: "model_change",
      id: shortId(),
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
      provider,
      modelId,
    };
    return this.appendEntry(entry);
  }

  appendThinkingLevelChange(thinkingLevel: string): string {
    const entry: SessionThinkingChangeEntry = {
      type: "thinking_level_change",
      id: shortId(),
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
      thinkingLevel,
    };
    return this.appendEntry(entry);
  }

  private appendEntry(entry: SessionEntry): string {
    this.entriesById.set(entry.id, entry);
    this.orderedEntries.push(entry);
    this.leafId = entry.id;
    if (this.persist && this.filePath) {
      this.flushEntry(entry);
    }
    return entry.id;
  }

  private flushEntry(entry: SessionEntry): void {
    if (!this.filePath) return;
    if (!this.persistedHeader) {
      if (this.sessionDir) mkdirSync(this.sessionDir, { recursive: true });
      writeFileSync(
        this.filePath,
        `${JSON.stringify(this.header)}\n${JSON.stringify(entry)}\n`,
        "utf8",
      );
      this.persistedHeader = true;
      return;
    }
    appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, "utf8");
  }
}

function encodeSessionDir(cwd: string): string {
  const safe = `--${resolve(cwd)
    .replace(/^[/\\]/, "")
    .replace(/[/\\:]/g, "-")}--`;
  return join(getDefaultSessionsDir(), safe);
}

function shortId(): string {
  return randomUUID().slice(0, 8);
}

/**
 * Entry id where verbatim history resumes after compaction: the nearest user or
 * assistant entry at or before `keepRecent` entries from the end. Starting on a
 * tool result would orphan it from its tool call, which providers reject.
 */
export function compactionKeepBoundary(
  branch: readonly SessionEntry[],
  keepRecent = 4,
): string | undefined {
  if (branch.length <= keepRecent + 2) return undefined;
  for (let i = branch.length - keepRecent; i >= 0; i--) {
    const entry = branch[i];
    if (
      entry?.type === "message" &&
      (entry.message.role === "user" || entry.message.role === "assistant")
    ) {
      return entry.id;
    }
  }
  return undefined;
}

export function extractMessageText(message: RookMessage): string {
  if (typeof message.content === "string") return message.content;
  return message.content
    .filter((part): part is TextPart => part.type === "text")
    .map((part) => part.text)
    .join("");
}

function normalizeSessionEntry(
  obj: Record<string, unknown>,
): SessionEntry | undefined {
  const id = typeof obj.id === "string" ? obj.id : shortId();
  const parentId = typeof obj.parentId === "string" ? obj.parentId : null;
  const timestamp =
    typeof obj.timestamp === "string"
      ? obj.timestamp
      : new Date().toISOString();

  switch (obj.type) {
    case "message":
      if (obj.message && typeof obj.message === "object") {
        return {
          type: "message",
          id,
          parentId,
          timestamp,
          message: obj.message as RookMessage,
        };
      }
      return undefined;
    case "custom":
      if (typeof obj.customType === "string") {
        return {
          type: "custom",
          id,
          parentId,
          timestamp,
          customType: obj.customType,
          ...(obj.data !== undefined ? { data: obj.data } : {}),
        };
      }
      return undefined;
    case "custom_message":
      if (typeof obj.customType === "string" && obj.content !== undefined) {
        return {
          type: "custom_message",
          id,
          parentId,
          timestamp,
          customType: obj.customType,
          content: obj.content as SessionCustomMessageEntry["content"],
          ...(typeof obj.display === "boolean" ? { display: obj.display } : {}),
          ...(obj.details !== undefined ? { details: obj.details } : {}),
        };
      }
      return undefined;
    case "compaction":
      if (typeof obj.summary === "string") {
        return {
          type: "compaction",
          id,
          parentId,
          timestamp,
          summary: obj.summary,
          ...(typeof obj.firstKeptEntryId === "string"
            ? { firstKeptEntryId: obj.firstKeptEntryId }
            : {}),
          ...(typeof obj.tokensBefore === "number"
            ? { tokensBefore: obj.tokensBefore }
            : {}),
          ...(obj.details !== undefined ? { details: obj.details } : {}),
        };
      }
      return undefined;
    case "branch_summary":
      if (typeof obj.summary === "string") {
        return {
          type: "branch_summary",
          id,
          parentId,
          timestamp,
          summary: obj.summary,
          ...(typeof obj.fromId === "string" ? { fromId: obj.fromId } : {}),
        };
      }
      return undefined;
    case "model_change":
      if (typeof obj.provider === "string" && typeof obj.modelId === "string") {
        return {
          type: "model_change",
          id,
          parentId,
          timestamp,
          provider: obj.provider,
          modelId: obj.modelId,
        };
      }
      return undefined;
    case "thinking_level_change":
      if (typeof obj.thinkingLevel === "string") {
        return {
          type: "thinking_level_change",
          id,
          parentId,
          timestamp,
          thinkingLevel: obj.thinkingLevel,
        };
      }
      return undefined;
    default:
      return undefined;
  }
}
