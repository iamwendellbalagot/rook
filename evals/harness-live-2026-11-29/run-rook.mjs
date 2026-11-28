import { cp, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPiAgentGateway } from "../../src/pi/pi-agent-gateway.ts";

const root = dirname(fileURLToPath(import.meta.url));
const workspace = await mkdtemp(join(tmpdir(), "rook-live-comparison-rook-"));
const sessions = await mkdtemp(join(tmpdir(), "rook-live-comparison-session-"));
const resultPath = join(root, "result-rook.json");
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

const events = [];
let providerRequests = 0;
let gateway;
let error;
const started = Date.now();
try {
  gateway = await createPiAgentGateway(workspace, {
    sessionDir: join(sessions, "sessions"),
    maxProviderRequests: 6,
    onProviderRequest: (count) => {
      providerRequests = count;
    },
    isolatedEvaluation: true,
    maxOutputTokensPerResponse: 3500,
  });
  const model = gateway.currentModel();
  if (model?.provider !== "openai" || model.id !== "gpt-6-luna") {
    throw new Error(`Unexpected model: ${JSON.stringify(model)}`);
  }
  gateway.setThinkingLevel("medium");
  gateway.setMode("build");
  gateway.setExternalAccessPrompt(async () => "deny");
  gateway.subscribe((event) => {
    if (
      ["tool_started", "tool_finished", "error", "message_complete"].includes(
        event.type,
      )
    ) {
      events.push({
        type: event.type,
        name: event.name,
        status: event.status,
        text: event.text?.slice(0, 3000),
        message: event.message?.slice(0, 500),
      });
    }
  });
  const timeout = setTimeout(() => {
    void gateway.cancel();
  }, 120_000);
  try {
    await gateway.send(await readFile(join(root, "PROMPT.md"), "utf8"));
  } finally {
    clearTimeout(timeout);
  }
} catch (caught) {
  error = caught instanceof Error ? caught.message : String(caught);
} finally {
  const result = {
    elapsedMs: Date.now() - started,
    model: gateway?.currentModel(),
    providerRequests,
    toolCalls: events.filter((event) => event.type === "tool_started").length,
    usage: gateway?.getUsageStats?.(),
    error,
    events,
  };
  await gateway?.dispose();
  await writeFile(resultPath, `${JSON.stringify(result, null, 2)}\n`);
  console.log(
    JSON.stringify({
      workspace,
      resultPath,
      providerRequests: result.providerRequests,
      toolCalls: result.toolCalls,
      guardViolations: result.guardViolations,
      error,
    }),
  );
}
