import { spawn, execFileSync } from "node:child_process";
import { cp, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const workspace = await mkdtemp(
  join(tmpdir(), "rook-live-comparison-opencode-"),
);
await cp(join(root, "fixture"), workspace, { recursive: true });
execFileSync("git", ["init", "-q"], { cwd: workspace });
execFileSync(
  "git",
  [
    "-c",
    "user.name=Evaluation",
    "-c",
    "user.email=eval@example.invalid",
    "add",
    ".",
  ],
  { cwd: workspace },
);
execFileSync(
  "git",
  [
    "-c",
    "user.name=Evaluation",
    "-c",
    "user.email=eval@example.invalid",
    "commit",
    "-qm",
    "baseline",
  ],
  { cwd: workspace },
);

const prompt = await readFile(join(root, "PROMPT.md"), "utf8");
const events = [];
let steps = 0;
let stderr = "";
let stopReason = "finished";
const started = Date.now();
// Do not attach this child to the calling OpenCode session/project.
const env = { ...process.env };
delete env.OPENCODE_SESSION_ID;
const child = spawn(
  "opencode",
  [
    "run",
    "--standalone",
    "--model",
    "openai/gpt-6-luna#medium",
    "--agent",
    "build",
    "--format",
    "json",
    prompt,
  ],
  {
    cwd: workspace,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  },
);
const kill = (reason) => {
  if (stopReason !== "finished") return;
  stopReason = reason;
  child.kill("SIGTERM");
};
const timeout = setTimeout(() => kill("120s timeout"), 120_000);
let partial = "";
child.stdout.on("data", (chunk) => {
  partial += chunk.toString();
  let newline;
  while ((newline = partial.indexOf("\n")) !== -1) {
    const line = partial.slice(0, newline);
    partial = partial.slice(newline + 1);
    try {
      const event = JSON.parse(line);
      events.push(event);
      const input = event.part?.state?.input;
      if (
        event.type === "tool_use" &&
        input &&
        typeof input === "object" &&
        ((typeof input.workdir === "string" && input.workdir !== workspace) ||
          (typeof input.path === "string" &&
            input.path.startsWith("/") &&
            !input.path.startsWith(`${workspace}/`)))
      ) {
        kill("tool targeted outside isolated workspace");
      }
      if (event.type === "step_start") {
        steps++;
        if (steps >= 7) kill("7 model steps");
      }
      if (events.length > 200) kill("200 emitted events without completion");
    } catch {
      /* Ignore non-JSON lines. */
    }
  }
});
child.stderr.on("data", (chunk) => {
  stderr = (stderr + chunk.toString()).slice(-30_000);
});
const exit = await new Promise((resolve) =>
  child.on("close", (code, signal) => resolve({ code, signal })),
);
clearTimeout(timeout);
const safeEvents = events.map((event) => {
  if (event.type === "step_finish")
    return { type: event.type, tokens: event.part?.tokens };
  if (event.type === "error") return { type: event.type, error: event.error };
  if (event.type !== "tool_use") return { type: event.type };
  const input = event.part?.state?.input;
  return {
    type: event.type,
    tool: event.part?.tool,
    status: event.part?.state?.status,
    error: event.part?.state?.error,
    requestedPath:
      typeof input?.path === "string"
        ? input.path.startsWith("/")
          ? "[absolute path]"
          : input.path
        : undefined,
    requestedWorkdir: input?.workdir ? "[absolute workdir]" : undefined,
  };
});
await writeFile(
  join(root, "result-opencode.json"),
  `${JSON.stringify({ elapsedMs: Date.now() - started, model: "openai/gpt-6-luna#medium", steps, stopReason, exit, events: safeEvents }, null, 2)}\n`,
);
console.log(
  JSON.stringify({
    workspace,
    elapsedMs: Date.now() - started,
    steps,
    stopReason,
    exit,
    eventTypes: [...new Set(events.map((event) => event.type))],
    stderr: stderr.slice(-500),
  }),
);
