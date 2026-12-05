import { stdin, stdout } from "node:process";
import { MockAgentGateway } from "./pi/mock-agent-gateway.js";
import { createPiAgentGateway } from "./pi/pi-agent-gateway.js";
import type { AgentGateway } from "./pi/agent-gateway.js";
import { RookStore } from "./db/store.js";
import { retrieveMemoryContext } from "./memory/context.js";
import { MemoryCaptureManager } from "./memory/capture.js";
import { resolveWorkspace } from "./repo/workspace.js";
import {
  createRepositoryInstructionsExtension,
  loadRepositoryInstructions,
} from "./repo/instructions.js";
import {
  createWorktree,
  inspectWorktreeChanges,
  listWorktrees,
  removeWorktree,
} from "./repo/worktrees.js";
import { createRookTui } from "./tui/rook-tui.js";
import { runStdioProcess, type StdioMode } from "./protocol/stdio.js";
import { ROOK_PACKAGE_VERSION } from "./version.js";
import { initialAppState, reduceAppState, type AppState } from "./app/state.js";
import {
  installSkills,
  listInstalledSkills,
  removeInstalledSkill,
  type SkillScope,
} from "./skills/manager.js";

export function parseCliArguments(
  args: string[],
  defaultCwd = process.cwd(),
): {
  cwd: string;
  prompt: string;
  mock: boolean;
  smoke: boolean;
  autoInterrogate?: boolean;
  autoFixInterrogation?: boolean;
} {
  const mock = args.includes("--mock") || args.includes("--smoke");
  const smoke = args.includes("--smoke");
  const noInterrogate = args.includes("--no-interrogate");
  const noAutoFix = args.includes("--no-auto-fix");
  const cwdIndex = args.indexOf("--cwd");
  const cwdArgument = cwdIndex === -1 ? undefined : args[cwdIndex + 1];
  if (cwdIndex !== -1 && !cwdArgument) throw new Error("--cwd requires a path");
  const cwd = cwdArgument ?? defaultCwd;
  const prompt =
    args
      .filter(
        (arg, index) =>
          arg !== "--mock" &&
          arg !== "--smoke" &&
          arg !== "--no-interrogate" &&
          arg !== "--no-auto-fix" &&
          arg !== "--cwd" &&
          (cwdIndex === -1 || index !== cwdIndex + 1),
      )
      .join(" ") || (smoke ? "smoke test" : "");
  return {
    cwd,
    prompt,
    mock,
    smoke,
    ...(noInterrogate ? { autoInterrogate: false } : {}),
    ...(noAutoFix ? { autoFixInterrogation: false } : {}),
  };
}

export async function main(args = process.argv.slice(2)): Promise<void> {
  if (args[0] === "--stdio") {
    let cwd: string | undefined;
    let mode: StdioMode | undefined;
    let autoApprove = false;
    let isolatedReview = false;
    const usage =
      "Usage: rook --stdio [--cwd PATH] [--mode ask|build] [--auto-approve] [--isolated-review]";
    for (let index = 1; index < args.length; index++) {
      const arg = args[index];
      if (arg === "--cwd") {
        if (cwd !== undefined || !args[index + 1]) throw new Error(usage);
        cwd = args[++index];
      } else if (arg === "--mode") {
        const value = args[++index];
        if (mode !== undefined || (value !== "ask" && value !== "build"))
          throw new Error(usage);
        mode = value;
      } else if (arg === "--auto-approve") {
        autoApprove = true;
      } else if (arg === "--isolated-review") {
        isolatedReview = true;
      } else {
        throw new Error(usage);
      }
    }
    await runStdioProcess(
      cwd ?? process.cwd(),
      process.env.LAPLACE_ROOK_SESSION_DIR,
      mode ?? "ask",
      autoApprove,
      isolatedReview,
    );
    return;
  }
  if (args[0] === "worktree") {
    await runWorktreeCommand(args.slice(1));
    return;
  }
  if (
    args[0] === "skills" &&
    (args.length === 1 ||
      args[1] === "list" ||
      args[1] === "install" ||
      args[1] === "remove" ||
      args[1] === "--help" ||
      args[1] === "-h")
  ) {
    await runSkillCommand(args.slice(1));
    return;
  }
  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      "Usage: rook [--cwd PATH] [--mock] [--no-interrogate] [--no-auto-fix] [PROMPT]\n       rook skills [list|install|remove] ...\n       rook worktree [create|list|remove] ...\n\nStart the Rook TUI, send a one-shot prompt, manage Rook-scoped skills, or manage isolated Git worktrees.\nOptions:\n  --no-interrogate  Disable automatic post-Build interrogation for this run\n  --no-auto-fix     Disable 1× automatic remediation after interrogation",
    );
    return;
  }
  if (args.includes("--version") || args.includes("-v")) {
    console.log(`rook ${ROOK_PACKAGE_VERSION}`);
    return;
  }

  const { cwd, prompt, mock, autoInterrogate, autoFixInterrogation } =
    parseCliArguments(args);
  if (!prompt && !stdin.isTTY) {
    throw new Error("Pass a prompt argument when running non-interactively.");
  }
  const workspace = mock ? undefined : await resolveWorkspace(cwd);
  const store = workspace ? await RookStore.open() : undefined;
  try {
    let memoryCapture: MemoryCaptureManager | undefined;
    if (workspace && store) {
      store.saveWorkspace(workspace.repository, workspace.snapshot);
      memoryCapture = new MemoryCaptureManager(
        store,
        workspace.repository,
        workspace.snapshot,
      );
      await memoryCapture.refresh();
    }
    const memoryContext =
      workspace && store
        ? async (userPrompt: string) => {
            await memoryCapture?.refresh();
            return retrieveMemoryContext(
              store,
              workspace.repository.id,
              userPrompt,
              memoryCapture?.currentSnapshot() ?? workspace.snapshot,
              { repositoryName: workspace.repository.displayName },
            );
          }
        : undefined;
    let loadedInstructionFiles: string[] | undefined;
    const repositoryInstructionsExtension = workspace
      ? createRepositoryInstructionsExtension(async (userPrompt) => {
          const result = await loadRepositoryInstructions(
            workspace.repository.root,
            userPrompt,
            { cwd },
          );
          loadedInstructionFiles = result.files;
          return result;
        })
      : undefined;
    const gateway = mock
      ? new MockAgentGateway()
      : await createPiAgentGateway(cwd, {
          ...(memoryContext ? { memoryContext } : {}),
          ...(repositoryInstructionsExtension
            ? { repositoryInstructionsExtension }
            : {}),
          ...(workspace
            ? {
                listRepositoryInstructions: async () =>
                  loadedInstructionFiles ??
                  (
                    await loadRepositoryInstructions(
                      workspace.repository.root,
                      "",
                      { cwd },
                    )
                  ).files,
              }
            : {}),
          ...(memoryCapture ? { memoryCapture } : {}),
          ...(autoInterrogate !== undefined ? { autoInterrogate } : {}),
          ...(autoFixInterrogation !== undefined
            ? { autoFixInterrogation }
            : {}),
        });
    await runApplication({
      cwd,
      prompt,
      gateway,
      ...(workspace ? { workspace } : {}),
      ...(memoryCapture ? { memoryCapture } : {}),
    });
  } finally {
    store?.close();
  }
}

async function runWorktreeCommand(args: string[]): Promise<void> {
  const [action, ...rest] = args;
  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      "Usage: rook worktree create [PATH] [--cwd REPOSITORY]\n       rook worktree list [--cwd REPOSITORY]\n       rook worktree diff PATH\n       rook worktree remove PATH [--cwd REPOSITORY]",
    );
    return;
  }
  if (action === "create") {
    const cwdIndex = rest.indexOf("--cwd");
    const path = rest[0]?.startsWith("--") ? undefined : rest[0];
    const cwd = cwdIndex >= 0 ? rest[cwdIndex + 1] : process.cwd();
    if (!cwd) throw new Error("--cwd requires a path.");
    const worktree = await createWorktree(cwd, path);
    console.log(
      `Created detached worktree: ${worktree.path}\nCommit: ${worktree.head}`,
    );
    console.log(
      `Start Rook there with: rook --cwd ${JSON.stringify(worktree.path)}`,
    );
    return;
  }
  if (action === "list") {
    const cwdIndex = rest.indexOf("--cwd");
    const cwd = cwdIndex >= 0 ? rest[cwdIndex + 1] : process.cwd();
    if (!cwd) throw new Error("--cwd requires a path.");
    const worktrees = await listWorktrees(cwd);
    console.log(
      worktrees.length
        ? worktrees
            .map(
              (worktree) =>
                `${worktree.path}  ${worktree.branch ?? "detached"}  ${worktree.head ?? ""}`,
            )
            .join("\n")
        : "No worktrees registered.",
    );
    return;
  }
  if (action === "diff") {
    const [path] = rest;
    if (!path) throw new Error("Usage: rook worktree diff <path>");
    console.log(await inspectWorktreeChanges(path));
    return;
  }
  if (action === "remove") {
    const [path, ...options] = rest;
    const cwdIndex = options.indexOf("--cwd");
    const cwd = cwdIndex >= 0 ? options[cwdIndex + 1] : process.cwd();
    if (!path || !cwd) {
      throw new Error("Usage: rook worktree remove <path> [--cwd REPOSITORY]");
    }
    await removeWorktree(cwd, path);
    console.log(`Removed worktree: ${path}`);
    return;
  }
  throw new Error(
    "Usage: rook worktree [create [PATH] [--cwd REPOSITORY]|list [--cwd REPOSITORY]|diff PATH|remove PATH [--cwd REPOSITORY]]",
  );
}

async function runSkillCommand(args: string[]): Promise<void> {
  const usage =
    "Usage: rook skills [list]\n       rook skills install <local-path|git-url|owner/repo> [--skill NAME] [--project|--global] [--cwd PATH]\n       rook skills remove <NAME> [--project|--global] [--cwd PATH]";
  if (args.includes("--help") || args.includes("-h")) {
    console.log(usage);
    return;
  }

  const [action = "list", ...rest] = args;
  if (action !== "list" && action !== "install" && action !== "remove") {
    throw new Error(`Unknown skills action '${action}'.\n${usage}`);
  }

  const options = parseSkillCommandOptions(rest);
  if (action === "list") {
    if (options.value)
      throw new Error(`Unexpected argument '${options.value}'.`);
    const skills = await listInstalledSkills(options.cwd);
    console.log(
      skills.length
        ? skills
            .map(
              (skill) =>
                `${skill.name} [${skill.scope}] — ${skill.description}`,
            )
            .join("\n")
        : "No Rook skills are installed.",
    );
    return;
  }

  if (!options.value) throw new Error(`Missing ${action} target.\n${usage}`);
  if (action === "install") {
    const installed = await installSkills(options.value, {
      cwd: options.cwd,
      scope: options.scope,
      ...(options.skillName ? { skillName: options.skillName } : {}),
    });
    console.log(
      installed
        .map(
          (skill) => `Installed ${skill.name} (${skill.scope}): ${skill.path}`,
        )
        .join("\n"),
    );
    return;
  }

  const removed = await removeInstalledSkill(options.value, {
    cwd: options.cwd,
    scope: options.scope,
  });
  console.log(
    removed
      ? `Removed ${options.value} from ${options.scope} skills.`
      : `No ${options.scope} skill named '${options.value}' was found.`,
  );
}

function parseSkillCommandOptions(args: string[]): {
  value?: string;
  cwd: string;
  scope: SkillScope;
  skillName?: string;
} {
  let value: string | undefined;
  let cwd = process.cwd();
  let scope: SkillScope = "project";
  let skillName: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--project" || arg === "--global") {
      scope = arg === "--global" ? "global" : "project";
    } else if (arg === "--cwd" || arg === "--skill") {
      const optionValue = args[index + 1];
      if (!optionValue) throw new Error(`${arg} requires a value.`);
      if (arg === "--cwd") cwd = optionValue;
      else skillName = optionValue;
      index += 1;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown skills option '${arg}'.`);
    } else if (value === undefined) {
      value = arg;
    } else {
      throw new Error(`Unexpected argument '${arg}'.`);
    }
  }
  return {
    ...(value ? { value } : {}),
    cwd,
    scope,
    ...(skillName ? { skillName } : {}),
  };
}

async function runApplication(options: {
  cwd: string;
  prompt: string;
  gateway: AgentGateway;
  workspace?: Awaited<ReturnType<typeof resolveWorkspace>>;
  memoryCapture?: MemoryCaptureManager;
}): Promise<void> {
  let state = reduceAppState(initialAppState(), { type: "startup_complete" });
  try {
    if (options.prompt) {
      state = await runPrompt(options.gateway, options.prompt, state);
      await options.memoryCapture?.flush();
      for (const notice of options.memoryCapture?.drainNotices() ?? []) {
        stdout.write(`\n${notice}\n`);
      }
      return;
    }
    const app = createRookTui({
      cwd: options.cwd,
      gateway: options.gateway,
      ...(options.workspace?.snapshot?.branch
        ? { branch: options.workspace.snapshot.branch }
        : {}),
      ...(options.workspace
        ? {
            repository: options.workspace.repository,
            snapshot: options.workspace.snapshot,
          }
        : {}),
      ...(options.memoryCapture
        ? { memoryCapture: options.memoryCapture }
        : {}),
    });
    await app.start();
    await options.memoryCapture?.flush();
  } finally {
    await options.gateway.dispose();
  }
}

async function runPrompt(
  gateway: AgentGateway,
  prompt: string,
  previousState: AppState,
): Promise<AppState> {
  let state = reduceAppState(previousState, { type: "prompt_submitted" });
  if (state.runState !== "running") {
    throw new Error("Cannot submit a prompt while the app is not ready.");
  }

  const unsubscribe = gateway.subscribe((event) => {
    if (event.type === "text_delta") {
      state = reduceAppState(state, event);
      stdout.write(event.text);
    }
    if (event.type === "run_settled") {
      state = reduceAppState(state, { type: "run_state", state: "settled" });
    }
    if (event.type === "error") {
      state = reduceAppState(state, event);
      console.error(`\nrook: ${event.message}`);
    }
    if (event.type === "interrogation_finished") {
      stdout.write(`\n\n${event.report}\n`);
      if (event.autoFixing) {
        stdout.write("\nAuto-fixing blocking defects (1×)…\n");
      }
    }
  });
  try {
    await gateway.send(prompt);
    if (state.runState === "running") {
      state = reduceAppState(state, { type: "run_state", state: "settled" });
    }
    stdout.write("\n");
    return state;
  } catch (error) {
    if (state.runState !== "failed") {
      state = reduceAppState(state, {
        type: "error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
    throw error;
  } finally {
    unsubscribe();
  }
}
