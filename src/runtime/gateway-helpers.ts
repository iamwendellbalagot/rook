import type { SessionPredictionStats } from "../pi/plyth-contracts.js";
import type { TaskChecklistItem } from "../pi/task-checklist.js";
import type { TaskState } from "../pi/task-state.js";
import { getRookSkillDirectories } from "../skills/manager.js";
import type { RookModelDescriptor } from "./llm-types.js";
import type { PiAiRuntimeAdapter } from "./pi-ai-adapter.js";
import { RookSessionStore, extractMessageText } from "./session-store.js";
import { loadSkillsFromDir, type LoadedSkill } from "./skills-loader.js";
import type { ExtensionAPI } from "./types.js";

export const DEFAULT_COMPACTION_THRESHOLD_RATIO = 0.85;
export const MIN_COMPACTION_CONTEXT_WINDOW = 16_000;

export function shouldCompactAtThreshold(
  tokens: number | null,
  contextWindow: number | undefined,
  ratio = DEFAULT_COMPACTION_THRESHOLD_RATIO,
): boolean {
  if (
    tokens === null ||
    !contextWindow ||
    contextWindow < MIN_COMPACTION_CONTEXT_WINDOW
  ) {
    return false;
  }
  return tokens >= Math.floor(contextWindow * ratio);
}

export function createLoopGuardExtension() {
  let lastFingerprint: string | undefined;
  let repeatCount = 0;

  return (pi: ExtensionAPI) => {
    pi.on("session_start", () => {
      lastFingerprint = undefined;
      repeatCount = 0;
    });
    pi.on("before_agent_start", (event) => {
      if (event.messageType === "user") {
        lastFingerprint = undefined;
        repeatCount = 0;
      }
    });
    pi.on("tool_call", (event) => {
      const fp = `${event.toolName}:${JSON.stringify(event.input ?? {})}`;
      if (fp === lastFingerprint) {
        repeatCount++;
        if (repeatCount >= 3) {
          return {
            block: true,
            reason: `Stall detected: identical tool call (${event.toolName}) repeated 3 times without progress. Switch approach, diagnose the failure, or report the obstruction.`,
          };
        }
      } else {
        lastFingerprint = fp;
        repeatCount = 1;
      }
    });
  };
}

export async function pickInitialModel(
  adapter: PiAiRuntimeAdapter,
): Promise<RookModelDescriptor | undefined> {
  const available = await adapter.getAvailableModels();
  if (available.length > 0) return available[0];
  const all = adapter.getModels();
  return all[0];
}

export function discoverRookSkills(cwd: string): LoadedSkill[] {
  const dirs = getRookSkillDirectories(cwd);
  const project = loadSkillsFromDir({
    dir: dirs.project,
    source: "rook-project",
  }).skills;
  const global = loadSkillsFromDir({
    dir: dirs.global,
    source: "rook-global",
  }).skills;
  const seen = new Set<string>();
  const merged: LoadedSkill[] = [];
  for (const skill of [...project, ...global]) {
    if (seen.has(skill.name)) continue;
    seen.add(skill.name);
    merged.push(skill);
  }
  return merged;
}

export function estimateTokens(
  messages: readonly { content: unknown }[],
): number {
  let chars = 0;
  for (const msg of messages) {
    chars +=
      typeof msg.content === "string"
        ? msg.content.length
        : JSON.stringify(msg.content).length;
  }
  return Math.ceil(chars / 4);
}

export async function generateRookCompactionSummary(params: {
  adapter: PiAiRuntimeAdapter;
  model: RookModelDescriptor | undefined;
  messages: ReturnType<RookSessionStore["buildContextMessages"]>;
  task: ReturnType<TaskState["snapshot"]>;
  checklist: readonly TaskChecklistItem[];
  memoryIds: readonly string[];
  customInstructions?: string;
}): Promise<string> {
  const lines: string[] = [];
  if (
    params.task.goal ||
    params.task.remaining.length ||
    params.task.blockers.length
  ) {
    lines.push(
      `Active task (${params.task.status}): ${params.task.goal || "(unspecified)"}`,
    );
    if (params.task.decisions.length) {
      lines.push(`Decisions: ${params.task.decisions.join("; ")}`);
    }
    if (params.task.remaining.length) {
      lines.push(`Remaining: ${params.task.remaining.join("; ")}`);
    }
    if (params.task.blockers.length) {
      lines.push(`Blockers: ${params.task.blockers.join("; ")}`);
    }
  }
  if (params.checklist.length) {
    lines.push(
      `Checklist:\n${params.checklist.map((item) => `- [${item.status}] ${item.title}`).join("\n")}`,
    );
  }
  if (params.memoryIds.length) {
    lines.push(`Supplied repo memory IDs: ${params.memoryIds.join(", ")}`);
  }

  // Use model to summarize conversation if available, otherwise deterministic fallback
  if (params.model && params.messages.length > 0) {
    const transcript = params.messages
      .slice(0, -2)
      .map((m) => `${m.role}: ${extractMessageText(m).slice(0, 600)}`)
      .filter((l) => l.length > 8)
      .join("\n");
    if (transcript) {
      try {
        let modelSummary = "";
        const stream = params.adapter.stream({
          model: params.model,
          systemPrompt:
            "Summarize this coding session concisely for handoff. Preserve key decisions, file paths edited, test/command outcomes, and open tasks. Do not invent facts.",
          messages: [
            {
              role: "user",
              content: `${params.customInstructions ? `Additional focus: ${params.customInstructions}\n\n` : ""}Transcript:\n${transcript}`,
              timestamp: Date.now(),
            },
          ],
          tools: [],
        });
        for await (const chunk of stream) {
          if (chunk.type === "done") {
            modelSummary = chunk.message.content
              .filter((p) => p.type === "text")
              .map((p) => p.text)
              .join("")
              .trim();
          }
        }
        if (modelSummary) lines.unshift(modelSummary);
      } catch {
        // Fall back to deterministic summary below.
      }
    }
  }

  if (lines.length === 0) {
    lines.push("Earlier conversation turns were compacted.");
  }
  return lines.join("\n\n");
}

export function emptyPredictionStats(): SessionPredictionStats {
  return {
    eligibleCommands: 0,
    predictedCommands: 0,
    invalidPredictions: 0,
    specificPredictions: 0,
    durationMs: 0,
    durationSamples: 0,
    verdicts: { hit: 0, miss: 0, vague: 0, none: 0, unscorable: 0 },
    baseline: {
      comparisons: 0,
      baselineCorrect: 0,
      agentCorrect: 0,
      unavailable: 0,
      invalidations: 0,
    },
  };
}
