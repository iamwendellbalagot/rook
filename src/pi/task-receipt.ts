import { relative, resolve, sep } from "node:path";
import {
  captureReceiptWorkspace,
  isReceiptPath,
} from "./plan-inspection-tool.js";
import { scanShell } from "../policy/shell-scanner.js";

const MAX_ROWS = 12;

export type TaskVerificationStatus =
  | "verified"
  | "stale"
  | "failed"
  | "blocked"
  | "unverified"
  | "no_edits";

export interface TaskReceiptCheckSummary {
  label: string;
  status: "passed" | "stale" | "failed" | "blocked" | "incomplete";
}

export interface TaskReceiptSummary {
  outcome: "finished" | "failed" | "cancelled";
  verificationStatus: TaskVerificationStatus;
  reproducedFailure?: boolean;
  editedFiles: string[];
  unattributedFiles: string[];
  checks: TaskReceiptCheckSummary[];
  partial: boolean;
  incompleteNotice?: string;
}
const CHECK_PREFIX =
  /^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test(?::[\w:-]{1,32})?|check|typecheck|lint|build)|(?:npx\s+)?(?:vitest|jest|mocha|pytest|tsc|eslint)|(?:go|cargo)\s+test|node\s+--test|python(?:3)?\s+-m\s+pytest)(?=\s|$)/;
/** Failure output from a check that could not start because its tool or environment is missing. */
const MISSING_ENVIRONMENT_OUTPUT =
  /command not found|is not recognized as an internal or external command|spawn \S+ ENOENT|Executable not found|\bsh: \S+: not found|No module named |ERR_MODULE_NOT_FOUND|Cannot find (?:package|module) ['"](?![./])[^'"]+['"]/i;

export function isMissingEnvironmentOutput(output: string): boolean {
  return MISSING_ENVIRONMENT_OUTPUT.test(output);
}

const READ_ONLY_TOOLS = new Set([
  "read",
  "ls",
  "find",
  "rook_inspect",
  "rook_search",
  "rook_map",
  "rook_code",
  "rook_impact",
]);

type Check = {
  label: string;
  status: "blocked" | "started" | "passed" | "failed or incomplete";
  revision: number;
  hadPriorEdit: boolean;
  sandboxUnavailable: boolean;
  fingerprint?: string;
};

export class TaskReceipt {
  private readonly start: ReturnType<typeof snapshot>;
  private readonly edits = new Set<string>();
  private readonly pendingEdits = new Map<string, string | undefined>();
  private readonly checks = new Map<string, Check>();
  private revision = 0;
  private reproducedFailureObserved = false;
  private partial = false;
  private notice?: string;
  outcome: "finished" | "failed" | "cancelled" = "finished";

  constructor(private readonly cwd: string) {
    this.start = snapshot(cwd);
  }

  blocked(
    tool: string,
    id: string,
    input: Record<string, unknown>,
    reason: string,
  ) {
    if (tool !== "bash") return;
    this.recordCheck(
      id,
      input.command,
      "blocked",
      reason.includes("required Bubblewrap sandbox runtime is unavailable"),
    );
  }

  started(tool: string, id: string, args: unknown) {
    let alreadyBlocked = false;
    for (const [key, check] of this.checks.entries()) {
      if (
        (key === id || key.startsWith(`${id}:`)) &&
        check.status === "blocked"
      ) {
        alreadyBlocked = true;
        break;
      }
    }
    if (alreadyBlocked) return;
    const input =
      args && typeof args === "object" ? (args as Record<string, unknown>) : {};
    if (tool === "edit" || tool === "write") {
      this.revision++;
      const path =
        typeof input.path === "string"
          ? relative(this.cwd, resolve(this.cwd, input.path))
              .split(sep)
              .join("/")
          : "";
      this.pendingEdits.set(id, isReceiptPath(path) ? path : undefined);
    } else if (tool === "bash") {
      // Bash may change files even when it looks like a verification command.
      this.revision++;
      this.recordCheck(id, input.command, "started");
    } else if (!READ_ONLY_TOOLS.has(tool)) {
      // External/unknown tools do not have a filesystem attribution contract.
      this.revision++;
    }
  }

  finished(id: string, isError: boolean, output = "") {
    if (this.pendingEdits.has(id)) {
      const path = this.pendingEdits.get(id);
      this.pendingEdits.delete(id);
      if (!isError) {
        if (path && (this.edits.has(path) || this.edits.size < MAX_ROWS)) {
          this.edits.add(path);
        } else this.partial = true;
      }
    }
    for (const [key, check] of this.checks.entries()) {
      if (
        (key === id || key.startsWith(`${id}:`)) &&
        check.status === "started"
      ) {
        if (isError && isMissingEnvironmentOutput(output)) {
          // The check never ran: the tool, module, or environment it needs is absent.
          check.status = "blocked";
          continue;
        }
        check.status = isError ? "failed or incomplete" : "passed";
        if (isError && !check.hadPriorEdit && this.edits.size === 0) {
          this.reproducedFailureObserved = true;
        }
        const value = fingerprint(snapshot(this.cwd));
        if (value !== undefined) check.fingerprint = value;
      }
    }
  }

  markIncomplete(notice: string) {
    this.outcome = "failed";
    this.notice = notice;
  }

  get isIncomplete(): boolean {
    return this.notice !== undefined;
  }

  private unattributedChanges(
    before: ReturnType<typeof snapshot>,
    end: ReturnType<typeof snapshot>,
  ): string[] {
    if (!before || !end || before.head !== end.head) return [];
    const observed = (scope: NonNullable<typeof before>, path: string) =>
      scope.paths.get(path) !== undefined ||
      (!scope.partial && !scope.paths.has(path));
    const paths = new Set([...before.paths.keys(), ...end.paths.keys()]);
    return [...paths].filter(
      (path) =>
        !this.edits.has(path) &&
        observed(before, path) &&
        observed(end, path) &&
        before.paths.get(path) !== end.paths.get(path),
    );
  }

  hasObservedEdits(): boolean {
    if (this.edits.size > 0) return true;
    return this.unattributedChanges(this.start, snapshot(this.cwd)).length > 0;
  }

  summary(): TaskReceiptSummary {
    const end = snapshot(this.cwd);
    const before = this.start;
    const endFingerprint = fingerprint(end);
    const unattributedFiles = this.unattributedChanges(before, end);
    const editedFiles = [...this.edits];
    const latestByLabel = new Map<string, TaskReceiptCheckSummary>();
    for (const check of this.checks.values()) {
      let status: TaskReceiptCheckSummary["status"];
      switch (check.status) {
        case "started":
          status = "incomplete";
          break;
        case "blocked":
          status = "blocked";
          break;
        case "failed or incomplete":
          status = "failed";
          break;
        case "passed":
          status =
            check.revision === this.revision &&
            check.fingerprint !== undefined &&
            check.fingerprint === endFingerprint
              ? "passed"
              : "stale";
          break;
      }
      latestByLabel.set(check.label, { label: check.label, status });
    }
    const checks = [...latestByLabel.values()];

    const hasEdits = editedFiles.length > 0 || unattributedFiles.length > 0;
    const hasFailed = checks.some(
      (check) => check.status === "failed" || check.status === "incomplete",
    );
    const hasStale = checks.some((check) => check.status === "stale");
    const hasPassed = checks.some((check) => check.status === "passed");
    const hasBlocked = checks.some((check) => check.status === "blocked");

    let verificationStatus: TaskVerificationStatus;
    if (!hasEdits && checks.length === 0) {
      verificationStatus = "no_edits";
    } else if (hasFailed) {
      verificationStatus = "failed";
    } else if (hasStale) {
      verificationStatus = "stale";
    } else if (hasPassed) {
      verificationStatus = "verified";
    } else if (hasBlocked) {
      verificationStatus = "blocked";
    } else if (!hasEdits) {
      verificationStatus = "no_edits";
    } else {
      verificationStatus = "unverified";
    }

    const partial =
      !before ||
      !end ||
      before.head !== end.head ||
      before.partial ||
      end.partial ||
      this.partial ||
      this.pendingEdits.size > 0;

    return {
      outcome: this.outcome,
      verificationStatus,
      ...(hasEdits && this.reproducedFailureObserved
        ? { reproducedFailure: true }
        : {}),
      editedFiles,
      unattributedFiles: unattributedFiles.slice(0, MAX_ROWS),
      checks,
      partial,
      ...(this.notice !== undefined ? { incompleteNotice: this.notice } : {}),
    };
  }

  render(): string {
    const end = snapshot(this.cwd);
    const before = this.start;
    const lines = [`Build-mode run ${this.outcome} · task receipt`];
    if (this.notice) lines.push(`  Incomplete: ${this.notice}`);
    const list = (label: string, paths: Iterable<string>) => {
      const items = [...paths];
      const remaining =
        items.length > MAX_ROWS ? ` (+${items.length - MAX_ROWS} more)` : "";
      if (items.length) {
        lines.push(
          `  ${label}: ${items.slice(0, MAX_ROWS).join(", ")}${remaining}`,
        );
      }
    };
    list("Successful Rook edit/write", this.edits);
    if (before) list("Dirty at run start", before.paths.keys());
    const unattributed = this.unattributedChanges(before, end);
    if (unattributed.length) {
      list(
        "Observed dirty-state changes not attributed to file tools",
        unattributed,
      );
    }
    if (
      !before ||
      !end ||
      before.head !== end.head ||
      before.partial ||
      end.partial ||
      this.partial ||
      this.pendingEdits.size
    ) {
      lines.push("  Receipt is partial; inspect /diff for the current state.");
    }
    if (!this.edits.size)
      lines.push("  No successful in-workspace file edits recorded.");
    if (!this.checks.size)
      lines.push("  No recognized checks observed in this run.");
    let hasPass = false;
    for (const check of this.checks.values()) {
      let status: string;
      switch (check.status) {
        case "started":
          status = "Incomplete";
          break;
        case "blocked":
          status = check.sandboxUnavailable
            ? "Blocked (sandbox unavailable)"
            : "Blocked";
          break;
        case "failed or incomplete":
          status = "Failed or incomplete";
          break;
        case "passed":
          hasPass = true;
          status =
            check.revision === this.revision &&
            check.fingerprint !== undefined &&
            check.fingerprint === fingerprint(end)
              ? "Passed when run"
              : "Passed before a later operation or workspace change (freshness uncertain)";
          break;
      }
      lines.push(`  ${status}: ${check.label}`);
    }
    if (hasPass) {
      lines.push(
        "  A pass records the command outcome, not verification of the full final diff.",
      );
    }
    lines.push("  Current diff: /diff");
    return lines.join("\n");
  }

  private recordCheck(
    id: string,
    command: unknown,
    status: "blocked" | "started",
    sandboxUnavailable = false,
  ) {
    if (typeof command !== "string") return;
    const trimmed = command.trim();
    const scan = scanShell(trimmed);
    const subcommands =
      scan.complete && scan.commands.length > 0 ? scan.commands : [trimmed];
    for (const sub of subcommands) {
      const subTrimmed = sub.trim();
      const prefix = CHECK_PREFIX.exec(subTrimmed)?.[0];
      if (!prefix) continue;
      if (this.checks.size >= MAX_ROWS) {
        this.checks.delete(this.checks.keys().next().value!);
        this.partial = true;
      }
      const label = prefix
        .replace(/test:[\w:-]+$/, "test:<script>")
        .replace(/\s+/g, " ");
      const key = `${id}:${label}`;
      this.checks.set(key, {
        label: label + (prefix.length < subTrimmed.length ? " …" : ""),
        status,
        revision: this.revision,
        hadPriorEdit: this.edits.size > 0,
        sandboxUnavailable,
      });
    }
  }
}

function fingerprint(value: ReturnType<typeof snapshot>): string | undefined {
  if (!value || value.partial) return undefined;
  return JSON.stringify([
    value.head,
    [...value.paths.entries()].sort(([a], [b]) => a.localeCompare(b)),
  ]);
}

function snapshot(cwd: string) {
  try {
    return captureReceiptWorkspace(cwd);
  } catch {
    return undefined;
  }
}
