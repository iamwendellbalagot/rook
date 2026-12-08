import { describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "../../src/runtime/types.js";
import {
  createCompletionGuardExtension,
  type CompletionGuardOptions,
} from "../../src/pi/completion-guard.js";

const pending = [
  { id: "impl", title: "Implement phase 2", status: "pending" as const },
];
const idleTask = {
  version: 3,
  revision: 0,
  goal: "Ship phases",
  goalTruncated: false,
  status: "active",
  userUpdates: [],
  constraints: [],
  decisions: [],
  remaining: [],
  blockers: [],
  operations: [],
} as const;

function harness(overrides: Partial<CompletionGuardOptions> = {}) {
  const handlers = new Map<string, (...args: any[]) => any>();
  const onIncomplete = vi.fn();
  const extension = createCompletionGuardExtension({
    getMode: () => "build",
    getChecklist: () => pending,
    getTask: () => idleTask as any,
    onIncomplete,
    ...overrides,
  });
  if (typeof extension === "function")
    throw new Error("Expected inline extension");
  extension.factory({
    on: (event: string, handler: (...args: any[]) => any) => {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
  } as unknown as ExtensionAPI);
  const settle = (outcome = "completed") =>
    handlers.get("agent_before_settle")?.({
      outcome,
      context: { pendingMessages: [] },
    });
  const work = () =>
    handlers.get("tool_execution_start")?.({ toolName: "edit" });
  const newPrompt = () =>
    handlers.get("before_agent_start")?.({ messageType: "user" });
  return { settle, work, newPrompt, onIncomplete };
}

describe("Rook completion guard", () => {
  it("continues a Build run with unfinished items until the cap, progress permitting", () => {
    const { settle, work, onIncomplete } = harness();
    for (let i = 0; i < 4; i++) {
      expect(settle()).toMatchObject({ continue: true });
      work();
    }
    expect(settle()).toBeUndefined();
    expect(onIncomplete).toHaveBeenCalledWith(
      "Stopped with unfinished items: Implement phase 2",
    );
  });

  it("stops after a continuation that produces no tool progress", () => {
    const { settle, onIncomplete } = harness();
    expect(settle()).toMatchObject({ continue: true });
    expect(settle()).toBeUndefined();
    expect(onIncomplete).toHaveBeenCalledOnce();
  });

  it("does not intervene in plan mode, paused tasks, blocked tasks, or aborted runs", () => {
    expect(harness({ getMode: () => "plan" }).settle()).toBeUndefined();
    expect(
      harness({
        getTask: () => ({ ...idleTask, status: "paused" }) as any,
      }).settle(),
    ).toBeUndefined();
    expect(
      harness({
        getTask: () => ({ ...idleTask, blockers: ["Need credentials"] }) as any,
      }).settle(),
    ).toBeUndefined();
    expect(harness().settle("aborted")).toBeUndefined();
  });

  it("stops when every checklist item and remaining task item is done", () => {
    expect(
      harness({
        getChecklist: () => [{ id: "a", title: "A", status: "completed" }],
      }).settle(),
    ).toBeUndefined();
  });

  it("resets its budget on a new user prompt", () => {
    const { settle, work, newPrompt } = harness();
    for (let i = 0; i < 4; i++) {
      settle();
      work();
    }
    newPrompt();
    expect(settle()).toMatchObject({ continue: true });
  });

  it("nudges Build runs with unverified, stale, or failed edits and skips verified/blocked/no_edits", () => {
    const makeReceipt = (
      verificationStatus:
        | "unverified"
        | "stale"
        | "failed"
        | "verified"
        | "blocked"
        | "no_edits",
    ) =>
      ({
        summary: () => ({
          outcome: "finished",
          verificationStatus,
          editedFiles: verificationStatus === "no_edits" ? [] : ["src/a.ts"],
          unattributedFiles: [],
          checks:
            verificationStatus === "failed"
              ? [{ label: "pnpm test", status: "failed" }]
              : [],
          partial: false,
        }),
      }) as any;

    const unverified = harness({
      getChecklist: () => [],
      getReceipt: () => makeReceipt("unverified"),
      getRecipeHints: () => [
        {
          name: "typecheck",
          program: "pnpm",
          args: ["typecheck"],
          command: "pnpm typecheck",
        },
      ],
    });
    const nudge = unverified.settle();
    expect(nudge).toMatchObject({ continue: true });
    expect(JSON.stringify(nudge)).toContain("pnpm typecheck");
    expect(unverified.settle()).toBeUndefined();
    expect(unverified.onIncomplete).toHaveBeenCalledWith(
      "Stopped with unverified workspace edits (src/a.ts)",
    );

    expect(
      harness({
        getChecklist: () => [],
        getReceipt: () => makeReceipt("stale"),
      }).settle(),
    ).toMatchObject({ continue: true });

    expect(
      harness({
        getChecklist: () => [],
        getReceipt: () => makeReceipt("failed"),
      }).settle(),
    ).toMatchObject({ continue: true });

    expect(
      harness({
        getChecklist: () => [],
        getReceipt: () => makeReceipt("verified"),
      }).settle(),
    ).toBeUndefined();

    expect(
      harness({
        getChecklist: () => [],
        getReceipt: () => makeReceipt("blocked"),
      }).settle(),
    ).toBeUndefined();

    expect(
      harness({
        getChecklist: () => [],
        getReceipt: () => makeReceipt("no_edits"),
      }).settle(),
    ).toBeUndefined();

    expect(
      harness({
        getChecklist: () => [],
        getVerifyBeforeSettle: () => false,
        getReceipt: () => makeReceipt("unverified"),
      }).settle(),
    ).toBeUndefined();
  });
});
