import { randomUUID } from "node:crypto";
import { lstat, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import {
  dirname,
  isAbsolute,
  basename,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import type { ExtensionAPI, InlineExtension } from "../runtime/types.js";
import type {
  PermissionDecision,
  PermissionMode,
  ExternalAccessChoice,
  ExternalAccessGrant,
  ExternalAccessRequest,
  SessionPermissionGrant,
} from "../pi/agent-gateway.js";
import type { TaskReceipt } from "../pi/task-receipt.js";
import { MAX_SHELL_COMMAND_LENGTH, shellTimeout } from "./shell-limits.js";
import { FileChangeRecovery } from "./file-change-recovery.js";
import {
  Permissions,
  matches,
  rookHome,
  systemPermissionPath,
  type PermissionResource,
} from "./permissions.js";
import { scanShell } from "./shell-scanner.js";

const READ_TOOLS = new Set(["read", "find", "ls"]);
const INSPECT_TOOLS = new Set([
  "rook_inspect",
  "rook_search",
  "rook_map",
  "rook_code",
  "rook_impact",
]);

export class ToolPolicy {
  private readonly fileRecovery: FileChangeRecovery;
  private mode: PermissionMode = "plan";
  private autoApprove = false;
  private readonly decisions: PermissionDecision[] = [];
  private activeShellId: string | undefined = undefined;
  private readonly activeMutations = new Map<string, string>();
  private readonly activeToolCalls = new Map<
    string,
    { type: "shell" | "mutation"; path?: string }
  >();
  private readonly grants: SessionPermissionGrant[] = [];
  private readonly sessionArtifacts = new Set<string>();
  private generation = 0;
  private permissions?: Promise<Permissions>;
  private externalAccessPrompt:
    | ((request: ExternalAccessRequest) => Promise<ExternalAccessChoice>)
    | undefined;

  constructor(
    private readonly cwd: string,
    permissions?: Permissions,
  ) {
    this.fileRecovery = new FileChangeRecovery(cwd);
    if (permissions) this.permissions = Promise.resolve(permissions);
  }
  async initialize(): Promise<void> {
    await this.rules();
  }
  async bindSession(session: string): Promise<void> {
    this.sessionArtifacts.clear();
    await this.fileRecovery.bindSession(session);
  }
  async allowSessionArtifact(path: string): Promise<void> {
    if (!path) return;
    try {
      this.sessionArtifacts.add(
        await canonicalPath(expandPath(this.cwd, path)),
      );
    } catch {
      /* ignore unresolvable artifact paths */
    }
  }
  private rules(): Promise<Permissions> {
    return (this.permissions ??= Permissions.load(this.cwd));
  }
  async beginToolExecution(
    id: string,
    name: string,
    input: unknown,
  ): Promise<void> {
    await this.fileRecovery.begin(id, name, input);
  }
  async finishToolExecution(
    id: string,
    name: string,
    error: boolean,
  ): Promise<void> {
    if (name === "edit" || name === "write")
      await this.fileRecovery.finish(id, error);
    this.finish(id);
  }
  finish(id: string, _name?: string, _error = false): void {
    const active = this.activeToolCalls.get(id);
    if (active) {
      if (active.type === "shell" && this.activeShellId === id) {
        this.activeShellId = undefined;
      } else if (
        active.type === "mutation" &&
        active.path &&
        this.activeMutations.get(active.path) === id
      ) {
        this.activeMutations.delete(active.path);
      }
      this.activeToolCalls.delete(id);
    }
  }
  get hasActiveWork(): boolean {
    return this.activeShellId !== undefined || this.activeMutations.size > 0;
  }
  getUndoPreview(): string {
    return this.fileRecovery.preview();
  }
  async undoLastFileChange(): Promise<string> {
    if (this.mode !== "build" || this.hasActiveWork)
      return "Undo requires idle Build mode.";
    // Recovery performs its own conflict/path validation. It must also respect edit policy.
    return this.fileRecovery
      .undo(
        async (path) => (await this.check("edit", { path }, "undo")).allowed,
      )
      .finally(() => this.finish("undo"));
  }
  setMode(mode: PermissionMode): void {
    if (this.mode !== mode) this.generation++;
    this.mode = mode;
  }
  getMode(): PermissionMode {
    return this.mode;
  }
  setAutoApprove(enabled: boolean): void {
    if (this.autoApprove !== enabled) this.generation++;
    this.autoApprove = enabled;
  }
  isAutoApproveEnabled(): boolean {
    return this.autoApprove;
  }
  getDecisions(): PermissionDecision[] {
    return this.decisions.map((item) => ({ ...item }));
  }
  setExternalAccessPrompt(handler: typeof this.externalAccessPrompt): void {
    this.generation++;
    this.externalAccessPrompt = handler;
  }
  getExternalAccessGrants(): ExternalAccessGrant[] {
    return [];
  }
  getSessionPermissionGrants(): SessionPermissionGrant[] {
    return this.grants.map((item) => ({ ...item }));
  }
  async getSavedPermissionGrants(): Promise<SessionPermissionGrant[]> {
    return (await this.rules()).listApprovals().map((item) => ({
      id: item.id,
      type: "tool",
      description: `${item.action}: ${item.resource}`,
      identity: item.resource,
      sourceName: item.action,
      workspace: this.cwd,
    }));
  }
  async revokeExternalAccessGrant(id: string): Promise<boolean> {
    this.generation++;
    const index = this.grants.findIndex((item) => item.id === id);
    if (index >= 0) {
      this.grants.splice(index, 1);
      const rules = await this.rules();
      rules.clearSession();
      // Revoking any session grant conservatively revokes all session approvals.
      this.grants.length = 0;
      return true;
    }
    return (await this.rules()).revoke(id);
  }
  clearSessionPermissionGrants(): void {
    this.generation++;
    this.grants.length = 0;
    this.sessionArtifacts.clear();
    void this.rules().then((rules) => rules.clearSession());
  }
  async canRead(path: string): Promise<boolean> {
    const rules = await this.rules();
    const target = await canonicalPath(resolve(this.cwd, path));
    return (
      rules.evaluate("read", resourcePath(rules.workspace, target)) === "allow"
    );
  }

  async check(
    name: string,
    input: Record<string, unknown>,
    id: string,
  ): Promise<PermissionDecision> {
    let reason: string;
    try {
      reason = await this.checkOperation(name, input, id);
    } catch (error) {
      this.finish(id);
      reason = `Permission check failed; access denied: ${error instanceof Error ? error.message : String(error)}`;
    }
    const decision = {
      toolName: name,
      allowed: reason.startsWith("Allowed "),
      reason,
      timestamp: new Date(),
      autoApproved: reason.includes("auto-approved"),
    };
    if (!decision.allowed) this.finish(id);
    this.decisions.push(decision);
    if (this.decisions.length > 100) this.decisions.shift();
    return { ...decision };
  }

  private async checkOperation(
    name: string,
    input: Record<string, unknown>,
    id: string,
  ): Promise<string> {
    if (name === "rook_job" && input.action === "start")
      return this.checkOperation("bash", input, id);
    const rules = await this.rules();
    const mutation = name === "edit" || name === "write";
    const shell = name === "bash";
    const mcp = name.startsWith("mcp__");
    const knownRead =
      READ_TOOLS.has(name) ||
      INSPECT_TOOLS.has(name) ||
      [
        "codemode",
        "tool_search",
        "rook_todo",
        "rook_task",
        "rook_history",
        "rook_agent",
      ].includes(name);
    if (this.mode !== "build" && (mutation || shell || (!mcp && !knownRead)))
      return "Plan mode blocks mutations, shell, and tools with unknown effects; switch to Build mode.";
    const rawCommand = shell ? input.command : undefined;
    if (shell) {
      if (
        typeof rawCommand !== "string" ||
        !rawCommand.trim() ||
        rawCommand.length > MAX_SHELL_COMMAND_LENGTH ||
        /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(
          rawCommand,
        )
      )
        return "A bounded shell command without control codes is required.";
      if (this.activeShellId !== undefined)
        return "Another shell command is active; concurrent execution is denied.";
      if (this.activeMutations.size > 0)
        return "Another file mutation or shell command is active; concurrent execution is denied.";
    }
    const rawPath =
      READ_TOOLS.has(name) || mutation
        ? typeof input.path === "string"
          ? input.path
          : mutation
            ? ""
            : "."
        : undefined;
    if (
      (READ_TOOLS.has(name) || mutation) &&
      (!rawPath || rawPath.includes("\0"))
    )
      return "A valid path is required.";
    let targetCanonical: string | undefined;
    if (mutation) {
      if (this.activeShellId !== undefined)
        return "Another file mutation or shell command is active; concurrent execution is denied.";
      try {
        targetCanonical = await canonicalPath(expandPath(this.cwd, rawPath!));
      } catch {
        targetCanonical = resolve(this.cwd, rawPath!);
      }
      if (this.activeMutations.has(targetCanonical))
        return "Another file mutation or shell command is active; concurrent execution is denied.";
    }
    if (name === "powershell")
      return "PowerShell is not enabled; use the bash tool.";
    if (
      INSPECT_TOOLS.has(name) &&
      name !== "rook_search" &&
      rules.hasReadRestrictions()
    )
      return "Aggregate inspection is disabled by scoped read restrictions; use individually permission-checked reads or rook_search.";
    if (mcp && !/^mcp__[a-zA-Z0-9_-]+__[a-zA-Z0-9_.-]+$/.test(name))
      return "Malformed MCP tool name.";

    if (shell) {
      this.activeShellId = id;
      this.activeToolCalls.set(id, { type: "shell" });
    } else if (mutation && targetCanonical) {
      this.activeMutations.set(targetCanonical, id);
      this.activeToolCalls.set(id, { type: "mutation", path: targetCanonical });
    }
    let allowed = false;
    try {
      const resources: PermissionResource[] = [];
      let request: ExternalAccessRequest;
      let remember = true;
      let environmentSetup = false;
      if (shell) {
        const command = rawCommand as string;
        const timeoutSeconds = shellTimeout(input.timeout);
        const scan = scanShell(command);
        if (!scan.complete && rules.hasShellDenials())
          return "Shell syntax cannot be reliably checked against configured denials; execution is denied.";
        const fullEffect = rules.evaluate("shell", command);
        if (fullEffect === "deny")
          return "Blocked by configured permission or policy.";
        if (scan.complete && !scan.hasGlob) {
          for (const [index, entry] of scan.commands.entries()) {
            const entryEffect = rules.evaluate("shell", entry);
            if (entryEffect === "deny")
              return "Blocked by configured permission or policy.";
            if (fullEffect === "allow" || entryEffect === "allow") continue;
            if (
              (await isSafeWorkspaceShellCommand(
                scan.argv[index] ?? [],
                (operand, write) =>
                  this.canAccessOperand(rules, operand, write),
              )) &&
              !rules.hasExplicitLayerRule("shell", entry, "ask") &&
              !rules.hasExplicitLayerRule("shell", command, "ask")
            )
              continue;
            resources.push({
              action: "shell",
              resource: shellGrantPattern(scan.argv[index] ?? [entry], entry),
            });
          }
        } else {
          for (const entry of scan.commands) {
            const entryEffect = rules.evaluate("shell", entry);
            if (entryEffect === "deny")
              return "Blocked by configured permission or policy.";
            if (fullEffect === "allow" || entryEffect === "allow") continue;
            resources.push({ action: "shell", resource: entry });
          }
        }
        const isDestructive = isDestructiveShellCommand(command, scan.argv);
        const localNpx = await this.localNpxInstalls(
          scan.argv,
          rules.workspace,
        );
        environmentSetup =
          fullEffect !== "allow" &&
          (scan.argv.some((words, index) =>
            isEnvironmentProvisioningCommand(words, localNpx.perCommand[index]),
          ) ||
            (!scan.complete &&
              (PROVISIONING_TEXT.test(command) ||
                npxTextNeedsInstall(command, localNpx.names))));
        if (
          !scan.complete ||
          scan.hasGlob ||
          isDestructive ||
          environmentSetup
        ) {
          remember = false;
          if (!resources.some((item) => item.action === "shell"))
            resources.push({ action: "shell", resource: command });
        }
        for (const path of scan.paths) {
          const target = await canonicalPath(expandPath(this.cwd, path));
          if (!isWithin(rules.workspace, target))
            resources.push({
              action: "external_directory",
              resource: `${await directoryBoundary(target)}/*`,
            });
        }
        if (!scan.complete)
          resources.push({ action: "external_directory", resource: "*" });
        request = {
          toolName: "bash",
          path: rules.workspace,
          folderPath: rules.workspace,
          access: "execute",
          command,
          timeoutSeconds,
          sandboxed: false,
          destructive: isDestructive,
          reason: isDestructive
            ? "Destructive action: explicit one-time approval required."
            : environmentSetup
              ? "Environment or package install: Rook does not set up environments on its own; explicit one-time approval required."
              : scan.complete && !scan.hasGlob
                ? "Host execution: command inspection is best effort, not isolation."
                : scan.hasGlob
                  ? "Shell glob wildcards require explicit approval to prevent unintentional path expansion."
                  : "Dynamic or unsupported shell syntax: explicit one-time approval required; nested effects cannot be inferred.",
        };
      } else if (READ_TOOLS.has(name) || mutation) {
        const target = await canonicalPath(
          expandPath(this.cwd, rawPath as string),
        );
        const folderPath = await directoryBoundary(target);
        if (
          mutation &&
          (isWithin(rookHome(), target) ||
            target === systemPermissionPath() ||
            target === resolve(rules.workspace, ".rook/permissions.json"))
        )
          return "Agent file tools cannot modify permission configuration or saved approvals; edit these settings yourself.";
        resources.push({
          action: mutation ? "edit" : "read",
          resource: resourcePath(rules.workspace, target),
        });
        if (name === "find")
          resources.push({
            action: "glob",
            resource: typeof input.pattern === "string" ? input.pattern : "*",
          });
        const isSessionArtifact =
          name === "read" && this.sessionArtifacts.has(target);
        if (!isWithin(rules.workspace, target) && !isSessionArtifact)
          resources.push({
            action: "external_directory",
            resource: `${folderPath}/*`,
          });
        request = {
          toolName: name,
          path: target,
          folderPath,
          access: mutation ? "write" : "read",
        };
      } else {
        const action =
          name === "rook_search"
            ? "grep"
            : name === "rook_agent"
              ? "subagent"
              : name;
        resources.push({
          action,
          resource:
            name === "rook_agent" && typeof input.name === "string"
              ? input.name
              : typeof input.query === "string"
                ? input.query
                : "*",
        });
        if (mcp) remember = this.mode === "build";
        request = mcp
          ? {
              toolName: name,
              serverName: name.split("__")[1]!,
              access: "mcp",
              inputSummary: summarizeInput(input),
            }
          : {
              toolName: name,
              sourceName: `registered:${name}`,
              access: "tool",
              inputSummary: summarizeInput(input),
              reason: "Tool permission requires approval.",
            };
      }
      const uniqueResources = deduplicateResources(resources);
      const effects = uniqueResources.map((item) =>
        rules.evaluate(item.action, item.resource),
      );
      if (effects.includes("deny"))
        return "Blocked by configured permission or policy.";
      const pending = uniqueResources.filter(
        (_item, index) => effects[index] === "ask",
      );
      if (!remember && !pending.length) pending.push(...uniqueResources);
      if (pending.length) {
        const isDestructive = request.destructive === true;
        const isExternalWrite =
          request.access === "write" &&
          uniqueResources.some((r) => r.action === "external_directory");
        const touchesSensitive = uniqueResources.some(
          (r) =>
            r.action === "read" &&
            (matches("*.env*", r.resource) ||
              matches("*.pem", r.resource) ||
              matches("*.key", r.resource) ||
              matches("*.ssh/*", r.resource) ||
              matches("*.aws/*", r.resource)),
        );
        const canAutoApprove =
          this.mode === "build" &&
          this.autoApprove &&
          !isDestructive &&
          !environmentSetup &&
          !isExternalWrite &&
          !touchesSensitive;

        if (!canAutoApprove) {
          const handler = this.externalAccessPrompt;
          if (!handler)
            return "Permission requires user approval; no interactive approval handler is available.";
          const generation = this.generation;
          const choice = await handler({
            ...request,
            permissionResources: pending,
            rememberAllowed: remember,
          });
          if (
            generation !== this.generation ||
            handler !== this.externalAccessPrompt
          )
            return "Approval expired after a mode, session, or authorization change.";
          if (
            !["once", "session", "always"].includes(choice) ||
            (!remember && choice !== "once")
          )
            return "Permission denied; this operation requires one-time approval.";
          if (choice === "always" || choice === "session") {
            await rules.grant(pending, choice === "always");
            if (choice === "session")
              this.grants.push({
                id: randomUUID(),
                type: shell ? "shell" : "tool",
                description: pending
                  .map((item) => `${item.action}: ${item.resource}`)
                  .join(", "),
                identity: JSON.stringify(pending),
                sourceName: name,
                workspace: rules.workspace,
                sandboxed: false,
              });
          }
        }
      }
      allowed = true;
      const autoNote =
        pending.length > 0 && this.mode === "build" && this.autoApprove
          ? " (auto-approved)"
          : "";
      return `Allowed by Rook permissions${autoNote}; shell and integrations run with host authority, not OS isolation.`;
    } finally {
      if (!allowed) this.finish(id);
    }
  }

  /**
   * For each parsed command, whether an `npx`/`bunx` target is already installed in the
   * directory it runs from (following `cd` in the same command). Installed binaries run
   * without a download, so they are not package installs.
   */
  private async localNpxInstalls(
    argv: readonly (readonly string[])[],
    workspace: string,
  ): Promise<{ perCommand: boolean[]; names: Set<string> }> {
    const perCommand: boolean[] = [];
    const names = new Set<string>();
    let dir: string | undefined = this.cwd;
    for (const words of argv) {
      const command = words.slice(commandWordsStart(words));
      const bin = command[0] ? basename(command[0]) : "";
      if (bin === "cd") {
        const target = command[1];
        dir =
          dir && target && !target.startsWith("-")
            ? expandPath(dir, target)
            : undefined;
        perCommand.push(false);
        continue;
      }
      const target = npxTarget(command.slice(1));
      const installed =
        (bin === "npx" || bin === "bunx") &&
        dir !== undefined &&
        target !== undefined &&
        (await hasLocalBinary(dir, target, workspace));
      if (installed && target) names.add(target);
      perCommand.push(installed);
    }
    return { perCommand, names };
  }

  private async canAccessOperand(
    rules: Permissions,
    operand: string,
    allowWrite = false,
  ): Promise<boolean> {
    if (!operand || operand.includes("\0")) return false;
    try {
      const target = await canonicalPath(expandPath(this.cwd, operand));
      if (!isWithin(rules.workspace, target)) return false;
      const resource = resourcePath(rules.workspace, target);
      if (rules.evaluate("read", resource) !== "allow") return false;
      if (!allowWrite) return true;
      if (
        isWithin(rookHome(), target) ||
        target === systemPermissionPath() ||
        target === resolve(rules.workspace, ".rook/permissions.json")
      )
        return false;
      return (
        rules.evaluate("edit", resource) !== "deny" &&
        !rules.hasExplicitLayerRule("edit", resource, "ask")
      );
    } catch {
      return false;
    }
  }
}

export function createToolPolicyExtension(
  policy: ToolPolicy,
  activeReceipt?: () => TaskReceipt | undefined,
): InlineExtension {
  return {
    name: "rook-tool-policy",
    factory(pi: ExtensionAPI) {
      pi.on("tool_call", async (event) => {
        const decision = await policy.check(
          event.toolName,
          event.input,
          event.toolCallId,
        );
        if (decision.allowed) return;
        activeReceipt?.()?.blocked(
          event.toolName,
          event.toolCallId,
          event.input,
          decision.reason,
        );
        return { block: true, reason: decision.reason };
      });
      pi.on("tool_execution_start", (event) => {
        activeReceipt?.()?.started(
          event.toolName,
          event.toolCallId,
          event.args,
        );
        return policy.beginToolExecution(
          event.toolCallId,
          event.toolName,
          event.args,
        );
      });
      pi.on("tool_execution_end", async (event) => {
        activeReceipt?.()?.finished(
          event.toolCallId,
          event.isError,
          (event.result?.content ?? [])
            .map((part) => (part.type === "text" ? part.text : ""))
            .join("\n"),
        );
        await policy.finishToolExecution(
          event.toolCallId,
          event.toolName,
          event.isError,
        );
      });
    },
  };
}

function expandPath(cwd: string, path: string): string {
  return resolve(
    cwd,
    path === "~"
      ? homedir()
      : path.startsWith("~/")
        ? resolve(homedir(), path.slice(2))
        : path,
  );
}
async function directoryBoundary(path: string): Promise<string> {
  try {
    if ((await lstat(path)).isDirectory()) return path;
  } catch {
    /* missing mutation target: authorize its parent */
  }
  return dirname(path);
}
export async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if (
      !error ||
      typeof error !== "object" ||
      !("code" in error) ||
      error.code !== "ENOENT" ||
      dirname(path) === path
    )
      throw error;
    // Existing dangling symlinks must not become apparently safe missing paths.
    try {
      if ((await lstat(path)).isSymbolicLink())
        throw new Error("Dangling symbolic link");
    } catch (failure) {
      if (
        !(
          failure &&
          typeof failure === "object" &&
          "code" in failure &&
          failure.code === "ENOENT"
        )
      )
        throw failure;
    }
    return resolve(await canonicalPath(dirname(path)), path.split(sep).at(-1)!);
  }
}
function resourcePath(root: string, path: string): string {
  return (isWithin(root, path) ? relative(root, path) || "." : path)
    .split(sep)
    .join("/");
}
function isWithin(root: string, path: string): boolean {
  const part = relative(root, path);
  return (
    part === "" ||
    (!isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`))
  );
}
function summarizeInput(input: Record<string, unknown>): string {
  let budget = 100;
  const visit = (value: unknown, key = "", depth = 0): unknown => {
    if (/secret|token|password|authorization|api.?key|credential/i.test(key))
      return "[redacted]";
    if (typeof value === "string")
      return value
        .replace(
          /\bBearer\s+\S+|\b(?:sk-|gh[pousr]_|github_pat_)[\w-]{16,}/gi,
          "[redacted]",
        )
        .slice(0, 200);
    if (!value || typeof value !== "object") return value;
    if (depth >= 5 || budget-- <= 0) return "[truncated]";
    if (Array.isArray(value))
      return value.slice(0, 20).map((item) => visit(item, "", depth + 1));
    return Object.fromEntries(
      Object.entries(value)
        .slice(0, 20)
        .map(([name, item]) => [name, visit(item, name, depth + 1)]),
    );
  };
  try {
    return JSON.stringify(visit(input)).slice(0, 800);
  } catch {
    return "<unavailable>";
  }
}

const READ_ONLY_SHELL_COMMANDS = new Set([
  "pwd",
  "whoami",
  "id",
  "uname",
  "date",
  "which",
  "true",
  "false",
  "basename",
  "dirname",
  "wc",
  "head",
  "tail",
  "sort",
  "uniq",
  "cut",
  "tr",
  "ls",
  "cat",
  "stat",
  "file",
  "readlink",
  "echo",
  "printf",
  "grep",
]);
const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "branch",
  "rev-parse",
  "ls-files",
  "describe",
  "remote",
]);
const WRITE_GIT_SUBCOMMANDS = new Set(["add", "commit", "switch"]);
const SAFE_RUN_SCRIPT =
  /^(?:test|lint|typecheck|check|format|fmt|build)(?:[:_-][\w-]+)?$/;

function isDestructiveShellCommand(
  command: string,
  argvList: string[][],
): boolean {
  if (/\b(?:rm\s+-[a-zA-Z]*[rR]|rm\s+--recursive)\b/.test(command)) return true;
  if (
    /\b(?:sudo|su|doas|dd\s+|mkfs|chmod\s+-[a-zA-Z]*[rR]|chown\s+-[a-zA-Z]*[rR])\b/.test(
      command,
    )
  )
    return true;
  for (const args of argvList) {
    if (!args.length) continue;
    const bin = basename(args[0]!);
    if (bin === "git") {
      const sub = args.find((a, i) => i > 0 && !a.startsWith("-"));
      if (!sub) continue;
      if (sub === "restore") {
        if (!args.includes("--staged") || args.includes("--worktree"))
          return true;
      }
      if (
        sub === "reset" &&
        args.some((a) => a === "--hard" || a === "--merge")
      )
        return true;
      if (
        sub === "clean" &&
        args.some((a) => /^(?:-[a-zA-Z]*f|--force)/.test(a))
      )
        return true;
      if (
        sub === "push" &&
        args.some(
          (a) =>
            a === "-f" ||
            a === "--force" ||
            a.startsWith("--force-with-lease") ||
            a === "--delete",
        )
      )
        return true;
      if (
        sub === "branch" &&
        args.some(
          (a) => a === "-D" || (a === "--delete" && args.includes("--force")),
        )
      )
        return true;
      if (
        (sub === "switch" || sub === "checkout") &&
        args.some(
          (a) => a === "-f" || a === "--force" || a === "--discard-changes",
        )
      )
        return true;
    }
    if (
      bin === "rm" &&
      args.some((a) => /^-[a-zA-Z]*[rR]/.test(a) || a === "--recursive")
    )
      return true;
  }
  return false;
}
const SAFE_PACKAGE_SUBCOMMANDS = new Set([
  "test",
  "t",
  "run",
  "check",
  "lint",
  "typecheck",
  "format",
  "fmt",
  "build",
  "ls",
  "list",
  "why",
  "outdated",
  "info",
  "view",
]);
/**
 * Commands that create or change host environments and toolchains (packages, virtualenvs,
 * language versions, system packages). Rook never runs these on its own to make a check
 * pass: they always need explicit approval, even under auto-approve, and are never remembered.
 */
const JS_PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const JS_PROVISIONING_SUBCOMMANDS = new Set([
  "i",
  "install",
  "ci",
  "add",
  "update",
  "up",
  "upgrade",
  "dlx",
  "create",
  "link",
  "global",
]);
const PYTHON_PACKAGE_TOOLS = new Set([
  "pip",
  "pip3",
  "pipenv",
  "poetry",
  "conda",
  "mamba",
  "micromamba",
]);
const SYSTEM_PACKAGE_MANAGERS = new Set([
  "brew",
  "apt",
  "apt-get",
  "apk",
  "yum",
  "dnf",
  "pacman",
  "zypper",
  "gem",
  "bundle",
]);
const VERSION_MANAGERS = new Set([
  "mise",
  "asdf",
  "nvm",
  "volta",
  "pyenv",
  "rbenv",
  "fnm",
]);
const PROVISIONING_TEXT =
  /\b(?:pip3?|pipx|poetry|pipenv|conda|mamba|micromamba)\s+(?:install|add|sync|create|inject)\b|\buv\s+(?:pip\s+(?:install|sync)|sync|add|venv|run|tool\s+(?:install|run)|python\s+install)\b|\b(?:python3?|py)\s+-m\s+(?:venv|virtualenv|ensurepip|pip\s+install)\b|\b(?:npm|pnpm|yarn|bun)\s+(?:i|install|ci|add|update|upgrade|dlx|create|global)\b|\bbrew\s+(?:install|reinstall|upgrade|tap)\b|\b(?:apt(?:-get)?|apk|yum|dnf|pacman|zypper|gem|bundle)\s+(?:install|add)\b|\bcargo\s+(?:install|binstall)\b|\bgo\s+(?:install|get)\b|\b(?:mise|asdf|nvm|volta|pyenv|rbenv|fnm)\s+(?:install|use)\b|\brustup\s+(?:install|update|default|toolchain|target|component)\b/;

export function isEnvironmentProvisioningCommand(
  commandWords: readonly string[],
  npxInstalledLocally = false,
): boolean {
  const argv = commandWords.slice(commandWordsStart(commandWords));
  if (!argv.length) return false;
  const bin = basename(argv[0]!);
  const positionals = argv.slice(1).filter((arg) => !arg.startsWith("-"));
  const first = positionals[0];
  const second = positionals[1];
  if (JS_PACKAGE_MANAGERS.has(bin)) {
    const { subcommand } = splitSubcommand(argv);
    if (!subcommand) return bin === "yarn";
    return JS_PROVISIONING_SUBCOMMANDS.has(subcommand);
  }
  if (bin === "npx" || bin === "bunx")
    return npxNeedsInstall(argv.slice(1), npxInstalledLocally);
  if (PYTHON_PACKAGE_TOOLS.has(bin)) {
    return ["install", "add", "sync", "create", "inject"].includes(first ?? "");
  }
  if (bin === "uv") {
    if (first === "sync" || first === "add" || first === "venv") return true;
    if (first === "run") return true;
    if (first === "pip") return second === "install" || second === "sync";
    if (first === "tool") return second === "install" || second === "run";
    if (first === "python") return second === "install";
    return false;
  }
  if (bin === "pipx") return ["install", "inject", "run"].includes(first ?? "");
  if (bin === "python" || bin === "python3" || bin === "py") {
    const moduleIndex = argv.indexOf("-m");
    if (moduleIndex === -1) return false;
    const module = argv[moduleIndex + 1];
    if (module === "venv" || module === "virtualenv" || module === "ensurepip")
      return true;
    return module === "pip" && argv[moduleIndex + 2] === "install";
  }
  if (bin === "cargo") {
    const { subcommand } = splitSubcommand(argv);
    return subcommand === "install" || subcommand === "binstall";
  }
  if (bin === "go") return first === "install" || first === "get";
  if (bin === "rustup") {
    if (first === "toolchain" || first === "target" || first === "component")
      return second === "install" || second === "add";
    return ["install", "update", "default"].includes(first ?? "");
  }
  if (SYSTEM_PACKAGE_MANAGERS.has(bin)) {
    return ["install", "add", "update", "upgrade", "reinstall", "tap"].includes(
      first ?? "",
    );
  }
  if (VERSION_MANAGERS.has(bin)) {
    return ["install", "use", "update"].includes(first ?? "");
  }
  return false;
}

const SAFE_CARGO_WRITE_SUBCOMMANDS = new Set([
  "check",
  "test",
  "clippy",
  "fmt",
  "build",
]);
const EXACT_ONLY_COMMANDS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "fish",
  "python",
  "python3",
  "node",
  "deno",
  "bun",
  "ruby",
  "perl",
  "php",
  "env",
  "sudo",
  "su",
  "doas",
  "eval",
  "exec",
  "xargs",
  "find",
  "curl",
  "wget",
  "ssh",
  "scp",
  "rsync",
  "rm",
  "rmdir",
  "mv",
  "cp",
  "chmod",
  "chown",
  "dd",
  "mkfs",
  "kill",
  "pkill",
  "killall",
]);
const SUBCOMMAND_RUNNERS = new Set([
  "git",
  "npm",
  "pnpm",
  "yarn",
  "cargo",
  "rustup",
  "go",
  "docker",
  "kubectl",
  "gh",
  "tauri",
  "uv",
  "pip",
  "pip3",
]);
const SAFE_PREFIX_CLIS = new Set([
  "vitest",
  "jest",
  "pytest",
  "tsc",
  "eslint",
  "prettier",
  "biome",
  "rustc",
  "rustfmt",
  "mkdir",
  "touch",
]);

function deduplicateResources(
  resources: PermissionResource[],
): PermissionResource[] {
  const seen = new Set<string>();
  return resources.filter((item) => {
    const key = `${item.action}\0${item.resource}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function allOperandsAccessible(
  operands: readonly string[],
  canAccessOperand: (operand: string, allowWrite?: boolean) => Promise<boolean>,
  allowWrite = false,
): Promise<boolean> {
  for (const operand of operands) {
    if (!operand || operand.startsWith("-")) continue;
    if (!(await canAccessOperand(operand, allowWrite))) return false;
  }
  return true;
}

const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Index of the command word after leading `VAR=value` assignments. */
function commandWordsStart(words: readonly string[]): number {
  let start = 0;
  while (start < words.length && ENV_ASSIGNMENT.test(words[start]!)) start++;
  return start;
}

/** True when `node_modules/.bin/<name>` exists from `dir` up to the workspace (or `dir` itself, when outside it). */
async function hasLocalBinary(
  dir: string,
  name: string,
  workspace: string,
): Promise<boolean> {
  if (!/^[A-Za-z0-9_.-]+$/.test(name)) return false;
  const bound = isWithin(workspace, dir) ? workspace : dir;
  let current = dir;
  while (isWithin(bound, current)) {
    const found = await stat(join(current, "node_modules", ".bin", name)).then(
      () => true,
      () => false,
    );
    if (found || current === bound) return found;
    current = dirname(current);
  }
  return false;
}

/** `npx` flags that make it download or install a package, even when a local copy exists. */
function isNpxInstallFlag(arg: string): boolean {
  return (
    arg === "-y" ||
    arg === "--yes" ||
    arg === "-p" ||
    arg === "--package" ||
    arg.startsWith("--package=") ||
    arg === "-c" ||
    arg === "--call" ||
    arg.startsWith("--call=")
  );
}

/** First non-flag word after `npx`/`bunx`, skipping flags such as `-q` or `--no-install`. */
function npxTarget(args: readonly string[]): string | undefined {
  return args.find((arg) => !arg.startsWith("-"));
}

/**
 * True when `npx` could download a package. `--no`/`--no-install` and an already-installed
 * local binary never download, so they are not installs; an unknown target under `--no-install`
 * simply fails to run and is still prompted as a shell command.
 */
function npxNeedsInstall(
  args: readonly string[],
  installedLocally = false,
): boolean {
  if (args.some(isNpxInstallFlag)) return true;
  const target = npxTarget(args);
  if (!target) return true;
  if (
    installedLocally ||
    args.includes("--no-install") ||
    args.includes("--no")
  )
    return false;
  return !localSafeCliName(target);
}

/** Fallback for shells the scanner cannot fully parse, e.g. `$(npx foo)` or `NODE_ENV=1 npx foo`. */
function npxTextNeedsInstall(
  command: string,
  installedNames: ReadonlySet<string>,
): boolean {
  for (const match of command.matchAll(/\b(?:npx|bunx)\b([^;&|\n()`$]*)/g)) {
    const args = match[1]!.trim().split(/\s+/).filter(Boolean);
    const target = npxTarget(args);
    if (
      npxNeedsInstall(args, target !== undefined && installedNames.has(target))
    )
      return true;
  }
  return false;
}

function localSafeCliName(executable: string): string | undefined {
  const normalized = executable.replaceAll("\\", "/");
  if (!normalized.includes("/")) {
    return SAFE_PREFIX_CLIS.has(normalized) ? normalized : undefined;
  }
  const match = /^(?:\.\/)?node_modules\/\.bin\/([A-Za-z0-9_.-]+)$/.exec(
    normalized,
  );
  return match && SAFE_PREFIX_CLIS.has(match[1]!) ? match[1] : undefined;
}

const LEADING_VALUE_OPTIONS = new Set([
  "-C",
  "--dir",
  "--prefix",
  "--filter",
  "--manifest-path",
  "--target",
]);

function splitSubcommand(
  args: readonly string[],
  unsafeLeadingFlag: (flag: string) => boolean = () => false,
): { subcommand?: string; rest: string[] } {
  const rest: string[] = [];
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("-")) {
      return { subcommand: arg, rest: [...rest, ...args.slice(i + 1)] };
    }
    if (unsafeLeadingFlag(arg)) return { rest: [] };
    rest.push(arg);
    if (LEADING_VALUE_OPTIONS.has(arg) && i + 1 < args.length) {
      rest.push(args[++i]!);
    }
  }
  return { rest };
}

function pathLikeOperands(
  args: readonly string[],
  checkAllNonFlags = false,
): string[] {
  const operands: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (LEADING_VALUE_OPTIONS.has(arg) && i + 1 < args.length) {
      const val = args[++i]!;
      if (arg !== "--target" && arg !== "--filter") {
        operands.push(val);
      }
      continue;
    }
    const flaggedPath = /^--(?:prefix|manifest-path|dir)=(.+)$/.exec(arg);
    if (flaggedPath) {
      operands.push(flaggedPath[1]!);
      continue;
    }
    if (
      !arg.startsWith("-") &&
      (checkAllNonFlags || arg.includes("/") || arg.includes("."))
    ) {
      operands.push(arg);
    }
  }
  return operands;
}

async function isSafeWorkspaceShellCommand(
  args: readonly string[],
  canAccessOperand: (operand: string, allowWrite?: boolean) => Promise<boolean>,
): Promise<boolean> {
  if (!args.length) return false;
  const bin = basename(args[0]!);
  if (READ_ONLY_SHELL_COMMANDS.has(bin)) {
    if (bin === "echo" || bin === "printf") return true;
    if (
      bin === "sort" &&
      args.some(
        (arg) =>
          arg === "-o" || arg.startsWith("-o") || arg.startsWith("--output"),
      )
    )
      return false;
    if (
      bin === "grep" &&
      args.some((arg) => arg === "-f" || arg.startsWith("--file"))
    )
      return false;
    return allOperandsAccessible(args.slice(1), canAccessOperand, false);
  }
  if (bin === "rg") {
    if (
      args.some(
        (arg) =>
          arg === "--pre" ||
          arg.startsWith("--pre=") ||
          arg.startsWith("--pre-glob"),
      )
    )
      return false;
    return allOperandsAccessible(
      pathLikeOperands(args.slice(1)),
      canAccessOperand,
      false,
    );
  }
  if (bin === "git") {
    const { subcommand, rest } = splitSubcommand(
      args,
      (flag) =>
        flag.startsWith("-c") ||
        flag.startsWith("--exec") ||
        flag.startsWith("--git-dir") ||
        flag.startsWith("--work-tree") ||
        flag.startsWith("--config"),
    );
    if (
      !subcommand ||
      (!READ_ONLY_GIT_SUBCOMMANDS.has(subcommand) &&
        !WRITE_GIT_SUBCOMMANDS.has(subcommand))
    )
      return false;
    if (
      subcommand === "switch" &&
      rest.some(
        (arg) =>
          arg === "-f" || arg === "--force" || arg === "--discard-changes",
      )
    )
      return false;
    if (
      rest.some(
        (arg) =>
          arg === "--ext-diff" ||
          arg === "--exec" ||
          arg.startsWith("--exec=") ||
          arg === "-o" ||
          arg.startsWith("--output") ||
          arg === "--textconv" ||
          arg === "--upload-pack" ||
          arg.startsWith("--upload-pack=") ||
          arg === "--receive-pack" ||
          arg.startsWith("--receive-pack="),
      )
    )
      return false;
    if (
      (subcommand === "branch" || subcommand === "remote") &&
      rest.some((arg) =>
        /^(?:-[dDmMf]|--delete|--move|--copy|--force|add|remove|rm|rename|set-url|prune)$/.test(
          arg,
        ),
      )
    )
      return false;
    if (
      subcommand === "restore" &&
      rest.some(
        (arg) =>
          arg === "--source" || arg.startsWith("--source=") || arg === "-s",
      )
    )
      return false;
    return allOperandsAccessible(
      pathLikeOperands(rest),
      canAccessOperand,
      WRITE_GIT_SUBCOMMANDS.has(subcommand),
    );
  }
  if (bin === "command") {
    if (
      args.length < 3 ||
      (args[1] !== "-v" && args[1] !== "-V") ||
      args.slice(2).some((arg) => arg.startsWith("-"))
    )
      return false;
    return allOperandsAccessible(
      pathLikeOperands(args.slice(2)),
      canAccessOperand,
      false,
    );
  }
  if (bin === "cargo") {
    if (args.length === 2 && (args[1] === "--version" || args[1] === "-V"))
      return true;
    const { subcommand, rest } = splitSubcommand(args);
    if (
      rest.some(
        (arg) =>
          arg === "--config" ||
          arg.startsWith("--config=") ||
          arg === "-Z" ||
          arg.startsWith("-Z"),
      )
    )
      return false;
    if (
      subcommand === "tree" ||
      subcommand === "metadata" ||
      subcommand === "pkgid"
    ) {
      if (!rest.includes("--offline") || !rest.includes("--locked"))
        return false;
      return allOperandsAccessible(
        pathLikeOperands(rest).filter(
          (arg) => arg.includes("/") || arg.startsWith("."),
        ),
        canAccessOperand,
        false,
      );
    }
    if (subcommand && SAFE_CARGO_WRITE_SUBCOMMANDS.has(subcommand)) {
      return allOperandsAccessible(
        pathLikeOperands(rest).filter(
          (arg) => arg.includes("/") || arg.startsWith("."),
        ),
        canAccessOperand,
        true,
      );
    }
    return false;
  }
  const safeCli = localSafeCliName(args[0]!);
  if (safeCli) {
    return allOperandsAccessible(
      pathLikeOperands(
        args.slice(1),
        safeCli === "mkdir" || safeCli === "touch",
      ),
      canAccessOperand,
      true,
    );
  }
  if (bin === "npx") {
    const rest = args.slice(1);
    if (npxNeedsInstall(rest)) return false;
    const target = npxTarget(rest);
    if (!target || !SAFE_PREFIX_CLIS.has(target)) return false;
    return allOperandsAccessible(
      pathLikeOperands(
        rest.slice(rest.indexOf(target) + 1),
        target === "mkdir" || target === "touch",
      ),
      canAccessOperand,
      true,
    );
  }
  if (bin === "npm" || bin === "pnpm" || bin === "yarn") {
    if (args.length === 2 && (args[1] === "--version" || args[1] === "-V"))
      return true;
    const { subcommand: sub, rest } = splitSubcommand(args);
    if (!sub) return false;
    if (sub === "run") {
      const scriptName = rest[0];
      if (!scriptName || !SAFE_RUN_SCRIPT.test(scriptName)) return false;
      return allOperandsAccessible(
        pathLikeOperands(rest.slice(1)),
        canAccessOperand,
        true,
      );
    }
    if (sub === "exec") {
      const targetIndex = rest[0] === "--" ? 1 : 0;
      const target = rest[targetIndex];
      const execTarget = target
        ? (localSafeCliName(target) ??
          (READ_ONLY_SHELL_COMMANDS.has(target) ? target : undefined))
        : undefined;
      if (!execTarget) return false;
      return allOperandsAccessible(
        pathLikeOperands(
          rest.slice(targetIndex + 1),
          execTarget === "mkdir" || execTarget === "touch",
        ),
        canAccessOperand,
        !READ_ONLY_SHELL_COMMANDS.has(execTarget),
      );
    }
    if (SAFE_PACKAGE_SUBCOMMANDS.has(sub)) {
      return allOperandsAccessible(
        pathLikeOperands(rest),
        canAccessOperand,
        true,
      );
    }
    return false;
  }
  if (
    bin === "rustc" &&
    args.length === 2 &&
    (args[1] === "--version" || args[1] === "-V")
  )
    return true;
  if (
    bin === "node" &&
    args.length === 2 &&
    (args[1] === "--version" || args[1] === "-V")
  )
    return true;
  return false;
}

function shellGrantPattern(args: readonly string[], fallback: string): string {
  const first = args[0];
  if (!first) return fallback;
  const bin = basename(first);
  if (EXACT_ONLY_COMMANDS.has(bin)) return fallback;
  const isSimpleToken = (value: string | undefined): value is string =>
    Boolean(
      value &&
        !value.startsWith("-") &&
        /^[A-Za-z0-9_@./:-]+$/.test(value) &&
        !value.includes("*"),
    );
  if (SUBCOMMAND_RUNNERS.has(bin)) {
    const sub = args[1];
    if (!isSimpleToken(sub)) return fallback;
    if (
      (bin === "npm" || bin === "pnpm" || bin === "yarn") &&
      (sub === "run" || sub === "exec" || sub === "dlx") &&
      isSimpleToken(args[2])
    )
      return `${first} ${sub} ${args[2]} *`;
    return `${first} ${sub} *`;
  }
  if (bin === "npx" && isSimpleToken(args[1])) {
    return `${first} ${args[1]} *`;
  }
  if (SAFE_PREFIX_CLIS.has(bin)) return `${first} *`;
  return fallback;
}
