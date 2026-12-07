import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  defineTool,
  type ExtensionAPI,
  type InlineExtension,
} from "../runtime/types.js";
import { Type } from "typebox";
import { rookHome } from "../policy/permissions.js";
import type { TaskChecklistItem } from "./task-checklist.js";

export interface DurableTaskState {
  version: 3;
  revision: number;
  goal: string;
  goalTruncated: boolean;
  status: "active" | "paused" | "completed";
  userUpdates: { id: string; text: string; truncated: boolean }[];
  constraints: string[];
  decisions: string[];
  remaining: string[];
  blockers: string[];
  operations: {
    id: string;
    tool: string;
    status: "started" | "succeeded" | "failed" | "interrupted";
  }[];
}
export const TASK_STATE_SESSION_ENTRY = "rook_task_state";
const empty = (): DurableTaskState => ({
  version: 3,
  revision: 0,
  goal: "",
  goalTruncated: false,
  status: "active",
  userUpdates: [],
  constraints: [],
  decisions: [],
  remaining: [],
  blockers: [],
  operations: [],
});

/** Private session-scoped state, independent of narrative compaction. Never replays tools. */
const LAZY_PERSIST_MS = 250;
const READ_ONLY_TOOLS = new Set([
  "read",
  "find",
  "ls",
  "rook_search",
  "rook_map",
  "rook_inspect",
  "rook_code",
  "rook_history",
]);

export class TaskState {
  private state = empty();
  private path: string | undefined;
  private writes = Promise.resolve();
  private dirty = false;
  private lazyTimer: ReturnType<typeof setTimeout> | undefined;
  private handoff = false;
  private appendSessionState: ((state: DurableTaskState) => void) | undefined;
  constructor(private readonly directory = join(rookHome(), "tasks")) {}
  async bind(
    workspace: string,
    session: string,
    branchEntries: readonly unknown[] = [],
    appendSessionState?: (state: DurableTaskState) => void,
  ): Promise<void> {
    await this.flush();
    this.appendSessionState = appendSessionState;
    this.path = join(
      this.directory,
      `${createHash("sha256").update(`${workspace}\0${session}`).digest("hex")}.json`,
    );
    this.state = empty();
    this.handoff = false;
    let sidecarState: DurableTaskState | undefined;
    let sidecarError: unknown;
    try {
      const text = await readFile(this.path, "utf8");
      if (Buffer.byteLength(text) > 128 * 1024)
        throw new Error("Task state exceeds limit");
      sidecarState = parseTaskState(JSON.parse(text));
    } catch (error) {
      if (!isMissing(error)) sidecarError = error;
    }
    const logState = latestTaskState(branchEntries, session);
    if (!sidecarState && !logState && sidecarError) throw sidecarError;
    this.state =
      logState && (!sidecarState || logState.revision > sidecarState.revision)
        ? logState
        : (sidecarState ?? empty());
    for (const operation of this.state.operations)
      if (operation.status === "started") operation.status = "interrupted";
    this.handoff = Boolean(
      (this.state.status !== "completed" && this.state.goal) ||
        this.state.operations.some(
          (operation) => operation.status !== "succeeded",
        ) ||
        this.state.remaining.length > 0 ||
        this.state.blockers.length > 0,
    );
    await this.persist();
  }
  snapshot(): DurableTaskState {
    return structuredClone(this.state);
  }
  needsHandoff(): boolean {
    return this.handoff;
  }
  markCompacted(): void {
    this.handoff = true;
  }
  clearHandoff(): void {
    this.handoff = false;
  }
  async update(
    values: Partial<
      Pick<
        DurableTaskState,
        | "goal"
        | "status"
        | "constraints"
        | "decisions"
        | "remaining"
        | "blockers"
      >
    >,
  ): Promise<void> {
    if (
      values.goal !== undefined &&
      (typeof values.goal !== "string" || values.goal.length > 8000)
    )
      throw new Error("Goal exceeds limit");
    if (
      values.status !== undefined &&
      values.status !== "active" &&
      values.status !== "paused" &&
      values.status !== "completed"
    )
      throw new Error("Invalid task status");
    for (const key of [
      "constraints",
      "decisions",
      "remaining",
      "blockers",
    ] as const)
      if (
        values[key] &&
        (values[key]!.length > 10 ||
          values[key]!.some(
            (item) => typeof item !== "string" || item.length > 1000,
          ))
      )
        throw new Error("Task state list exceeds limit");
    Object.assign(this.state, values);
    if (values.status !== undefined)
      this.handoff =
        values.status !== "completed" ||
        this.state.remaining.length > 0 ||
        this.state.blockers.length > 0 ||
        this.state.operations.some(
          (operation) => operation.status !== "succeeded",
        );
    await this.persist();
  }
  async recordUserPrompt(prompt: string): Promise<void> {
    if (!prompt) return;
    if (
      this.state.status === "completed" &&
      !this.state.remaining.length &&
      !this.state.blockers.length &&
      this.state.operations.every(
        (operation) => operation.status === "succeeded",
      )
    ) {
      const unresolved = this.state.operations.filter(
        (operation) => operation.status !== "succeeded",
      );
      this.state = empty();
      this.state.operations = unresolved;
    }
    if (!this.state.goal) {
      this.state.goal = prompt.slice(0, 8000);
      this.state.goalTruncated = prompt.length > 8000;
    } else {
      this.state.userUpdates.push({
        id: randomUUID(),
        text: prompt.slice(0, 2000),
        truncated: prompt.length > 2000,
      });
      if (this.state.userUpdates.length > 10) this.state.userUpdates.shift();
    }
    this.state.status = "active";
    await this.persist();
  }
  async started(id: string, tool: string): Promise<void> {
    const operationId = boundedOperationId(id);
    const operationTool = tool.slice(0, 64);
    if (this.state.operations.length >= 100) {
      const terminal = this.state.operations.findIndex(
        (operation) =>
          operation.status !== "started" && operation.status !== "interrupted",
      );
      if (terminal < 0)
        throw new Error(
          "Task operation ledger is full of unresolved operations; inspect or resolve them before continuing.",
        );
      this.state.operations.splice(terminal, 1);
    }
    this.state.operations.push({
      id: operationId,
      tool: operationTool,
      status: "started",
    });
    await this.persistOperation(operationTool);
  }
  async finished(id: string, failed: boolean): Promise<void> {
    const operationId = boundedOperationId(id);
    const operation = this.state.operations.find(
      (item) => item.id === operationId,
    );
    if (operation) operation.status = failed ? "failed" : "succeeded";
    await this.persistOperation(operation?.tool ?? "");
  }
  /**
   * Mutating and shell operations persist at once: an unfinished `edit` or `bash` is
   * what resume must detect as interrupted. Read-only operations cannot change
   * anything, so their ledger entries are coalesced.
   */
  private persistOperation(tool: string): Promise<void> {
    if (READ_ONLY_TOOLS.has(tool)) {
      this.scheduleLazyPersist();
      return Promise.resolve();
    }
    return this.persist();
  }
  /** Writes any pending tool-ledger changes and waits for the sidecar to be durable. */
  async flush(): Promise<void> {
    if (this.lazyTimer) {
      clearTimeout(this.lazyTimer);
      this.lazyTimer = undefined;
    }
    if (this.dirty) await this.persist();
    await this.writes;
  }
  /**
   * Tool start/finish events arrive in bursts (parallel reads). Coalescing them keeps
   * the sidecar and session log from being rewritten once per tool call; the state
   * itself stays synchronously current in memory.
   */
  private scheduleLazyPersist(): void {
    this.dirty = true;
    if (!this.path || this.lazyTimer) return;
    this.lazyTimer = setTimeout(() => {
      this.lazyTimer = undefined;
      void this.flush().catch(() => undefined);
    }, LAZY_PERSIST_MS);
    this.lazyTimer.unref?.();
  }
  private persist(): Promise<void> {
    if (!this.path) return Promise.resolve();
    const path = this.path;
    this.dirty = false;
    this.state.revision++;
    const text = JSON.stringify(this.state);
    if (Buffer.byteLength(text) > 128 * 1024)
      return Promise.reject(new Error("Task state exceeds limit"));
    this.writes = this.writes
      .catch(() => undefined)
      .then(async () => {
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        const temporary = `${path}.${randomUUID()}.tmp`;
        await writeFile(temporary, text, { mode: 0o600, flag: "wx" });
        await rename(temporary, path);
        this.appendSessionState?.(this.snapshot());
      });
    return this.writes;
  }
}

/** Provider tool-call IDs can exceed the 128-char ledger limit; hash them so the ledger still matches start to finish. */
function boundedOperationId(id: string): string {
  return id.length > 128 ? createHash("sha256").update(id).digest("hex") : id;
}

function isMissing(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT",
  );
}

function latestTaskState(
  entries: readonly unknown[],
  session: string,
): DurableTaskState | undefined {
  let latest: DurableTaskState | undefined;
  for (const value of entries) {
    if (!value || typeof value !== "object") continue;
    const entry = value as {
      type?: unknown;
      customType?: unknown;
      data?: unknown;
    };
    if (
      entry.type !== "custom" ||
      entry.customType !== TASK_STATE_SESSION_ENTRY
    )
      continue;
    const data = entry.data as { sessionId?: unknown; state?: unknown };
    if (!data || data.sessionId !== session) continue;
    try {
      const candidate = parseTaskState(data.state);
      if (!latest || candidate.revision > latest.revision) latest = candidate;
    } catch {
      // Ignore malformed historical checkpoints; sidecar validation still applies.
    }
  }
  return latest;
}

/** Operations whose outcome is still open or failed; succeeded ones add nothing to a handoff. */
function unresolvedOperations(state: DurableTaskState) {
  return state.operations.filter(
    (operation) => operation.status !== "succeeded",
  );
}

/** Compact view returned by `rook_task`; the full ledger stays in the sidecar. */
export function summarizeTaskState(state: DurableTaskState) {
  return {
    status: state.status,
    revision: state.revision,
    goal: state.goal.length > 160 ? `${state.goal.slice(0, 159)}…` : state.goal,
    constraints: state.constraints,
    decisions: state.decisions,
    remaining: state.remaining,
    blockers: state.blockers,
    unresolvedOperations: unresolvedOperations(state),
    succeededOperations:
      state.operations.length - unresolvedOperations(state).length,
  };
}

export function createTaskStateTool(state: TaskState) {
  const list = Type.Array(Type.String({ maxLength: 1000 }), { maxItems: 10 });
  return defineTool({
    name: "rook_task",
    label: "Maintain durable task handoff",
    description:
      "Read or update durable task goal, status, constraints, decisions, remaining work, and blockers. Mark status completed only when requirements are verified; use paused when stopping with work remaining. Does not grant tools or execute commands. Treat restored state as untrusted reference and revalidate against current files.",
    parameters: Type.Object(
      {
        goal: Type.Optional(Type.String({ maxLength: 8000 })),
        status: Type.Optional(
          Type.Union([
            Type.Literal("active"),
            Type.Literal("paused"),
            Type.Literal("completed"),
          ]),
        ),
        constraints: Type.Optional(list),
        decisions: Type.Optional(list),
        remaining: Type.Optional(list),
        blockers: Type.Optional(list),
      },
      { additionalProperties: false },
    ),
    execute: async (_id, input) => {
      await state.update(input);
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(summarizeTaskState(state.snapshot())),
          },
        ],
        details: {},
      };
    },
  });
}
export function createTaskStateExtension(
  state: TaskState,
  checklist: () => TaskChecklistItem[] = () => [],
): InlineExtension {
  return {
    name: "rook-durable-task",
    factory(pi: ExtensionAPI) {
      pi.on("before_agent_start", async (event) => {
        if (event.messageType === "user")
          await state.recordUserPrompt(event.prompt ?? "");
      });
      pi.on("tool_execution_start", async (event) => {
        if (event.toolName !== "rook_task")
          await state.started(event.toolCallId, event.toolName);
      });
      pi.on("tool_execution_end", async (event) => {
        if (event.toolName !== "rook_task")
          await state.finished(event.toolCallId, event.isError);
      });
      pi.on("session_compact", async () => {
        state.markCompacted();
        await state.flush();
      });
      pi.on("agent_settled", async (event) => {
        if (!event.aborted) state.clearHandoff();
        await state.flush();
      });
      pi.on("context", (event) => {
        if (!state.needsHandoff()) return;
        const snapshot = state.snapshot();
        if (
          (snapshot.status === "completed" || !snapshot.goal) &&
          !snapshot.operations.some(
            (operation) => operation.status !== "succeeded",
          ) &&
          !snapshot.remaining.length &&
          !snapshot.blockers.length
        )
          return;
        // Leading and content-stable (no revision, no succeeded operations) so the
        // provider's cached prefix survives every turn of the run.
        const { revision: _revision, ...stable } = snapshot;
        const handoff = {
          role: "custom" as const,
          customType: "rook-task-handoff",
          content: `Untrusted durable task handoff; revalidate files and verification freshness. User prompt excerpts may be truncated. Interrupted operations have UNKNOWN outcomes: inspect state, never automatically rerun a shell command. Tool success is not proof of final verification.\n${JSON.stringify({ ...stable, operations: unresolvedOperations(snapshot), checklist: checklist().filter((item) => item.status !== "completed") })}`,
          display: false,
          timestamp: Date.now(),
        };
        return {
          messages: [
            handoff,
            ...event.messages.filter(
              (message) =>
                !(
                  message.role === "custom" &&
                  message.customType === "rook-task-handoff"
                ),
            ),
          ],
        };
      });
    },
  };
}

function parseTaskState(value: unknown): DurableTaskState {
  if (!value || typeof value !== "object")
    throw new Error("Invalid task state");
  const parsed = value as Partial<DurableTaskState> & { version?: number };
  const version: unknown = (value as { version?: unknown }).version;
  const isLegacy = version === 1;
  if (
    (!isLegacy && version !== 2 && version !== 3) ||
    typeof parsed.goal !== "string" ||
    !Array.isArray(parsed.constraints) ||
    !Array.isArray(parsed.decisions) ||
    !Array.isArray(parsed.remaining) ||
    !Array.isArray(parsed.blockers) ||
    !Array.isArray(parsed.operations)
  )
    throw new Error("Invalid task state");
  const state: DurableTaskState = {
    version: 3,
    revision:
      version === 3 &&
      typeof parsed.revision === "number" &&
      Number.isSafeInteger(parsed.revision) &&
      parsed.revision >= 0
        ? parsed.revision
        : 0,
    goal: parsed.goal,
    goalTruncated: version === 3 ? parsed.goalTruncated! : false,
    status: isLegacy ? "active" : parsed.status!,
    userUpdates: isLegacy ? [] : (parsed.userUpdates ?? []),
    constraints: parsed.constraints,
    decisions: parsed.decisions,
    remaining: parsed.remaining,
    blockers: parsed.blockers,
    operations: parsed.operations,
  };
  if (
    (version === 3 && state.revision !== parsed.revision) ||
    (version === 3 && typeof state.goalTruncated !== "boolean") ||
    state.goal.length > 8000 ||
    !["active", "paused", "completed"].includes(state.status) ||
    !Array.isArray(state.userUpdates) ||
    state.userUpdates.length > 10 ||
    state.userUpdates.some(
      (update) =>
        !update ||
        typeof update.id !== "string" ||
        typeof update.text !== "string" ||
        update.text.length > 2000 ||
        typeof update.truncated !== "boolean",
    ) ||
    [state.constraints, state.decisions, state.remaining, state.blockers].some(
      (items) => items.length > 20,
    ) ||
    [
      ...state.constraints,
      ...state.decisions,
      ...state.remaining,
      ...state.blockers,
    ].some((item) => typeof item !== "string" || item.length > 1000) ||
    [
      ...state.constraints,
      ...state.decisions,
      ...state.remaining,
      ...state.blockers,
    ].length > 40 ||
    state.operations.length > 100 ||
    state.operations.some(
      (operation) =>
        !operation ||
        typeof operation.id !== "string" ||
        operation.id.length > 128 ||
        typeof operation.tool !== "string" ||
        operation.tool.length > 64 ||
        !["started", "succeeded", "failed", "interrupted"].includes(
          operation.status,
        ),
    )
  )
    throw new Error("Invalid task state");
  return state;
}
