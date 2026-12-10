import { CircuitBreaker, type CircuitVerdict } from "plyth-core";
import type { TaskChecklistItem } from "../pi/task-checklist.js";
import type { TaskReceiptSummary } from "../pi/task-receipt.js";
import type { TaskState } from "../pi/task-state.js";
import { getRookSkillDirectories } from "../skills/manager.js";
import type { RookModelDescriptor } from "./llm-types.js";
import type { PiAiRuntimeAdapter } from "./pi-ai-adapter.js";
import { RookSessionStore, extractMessageText } from "./session-store.js";
import { loadSkillsFromDir, type LoadedSkill } from "./skills-loader.js";
import type { ExtensionAPI } from "./types.js";

export const DEFAULT_COMPACTION_THRESHOLD_RATIO = 0.8;
export const MAX_AUTO_COMPACTION_TOKENS = 250_000;
export const MIN_COMPACTION_CONTEXT_WINDOW = 16_000;
/** Recent messages kept verbatim in the compaction transcript; older ones are truncated. */
const RECENT_VERBATIM_MESSAGES = 4;

/**
 * Auto-compaction fires at the lower of `ratio × contextWindow` and an absolute
 * ceiling: large-window models otherwise drift to 300K+ tokens before compacting.
 */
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
  const limit = Math.min(
    Math.floor(contextWindow * ratio),
    MAX_AUTO_COMPACTION_TOKENS,
  );
  return tokens >= limit;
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

const VERIFICATION_COMMAND_RE =
  /(?:^|\s|&&|\|\||;)(?:npm\s+(?:test|run\s+(?:test|typecheck|build|lint|check))\b|pnpm\s+(?:test|typecheck|build|lint|check|vitest|exec\s+vitest)\b|yarn\s+(?:test|typecheck|build|lint)\b|npx\s+(?:vitest|jest|tsc|eslint|prettier)\b|vitest\b|jest\b|pytest\b|python3?\s+-m\s+pytest\b|cargo\s+(?:test|check|clippy|build)\b|go\s+test\b|tsc\b|eslint\b|ruff\b)/i;

export function createCircuitBreakerExtension(
  cwd: string,
  options: {
    breaker?: CircuitBreaker;
    onTrip?: (verdict: CircuitVerdict) => void;
  } = {},
) {
  const breaker = options.breaker ?? new CircuitBreaker();

  return (pi: ExtensionAPI) => {
    const resetState = () => {
      breaker.reset();
    };
    pi.on("session_start", resetState);
    pi.on("session_before_switch", resetState);
    pi.on("session_before_fork", resetState);
    pi.on("before_agent_start", (event) => {
      if (event.messageType === "user") {
        breaker.reset();
      }
    });

    pi.on("tool_result", (event) => {
      let verdict: CircuitVerdict | undefined;

      if (
        (event.toolName === "edit" || event.toolName === "write") &&
        !event.isError
      ) {
        const file =
          typeof event.input.path === "string" ? event.input.path : "";
        if (!file) return;
        const details =
          event.details && typeof event.details === "object"
            ? (event.details as {
                diff?: unknown;
                firstChangedLine?: unknown;
              })
            : undefined;
        const diffText =
          typeof details?.diff === "string" ? details.diff : undefined;
        const line =
          typeof details?.firstChangedLine === "number"
            ? details.firstChangedLine
            : 1;
        const addedText =
          typeof event.input.newText === "string"
            ? event.input.newText
            : typeof event.input.content === "string"
              ? event.input.content
              : "";
        verdict = breaker.recordEdit(
          {
            file,
            ...(diffText ? { diffText } : { addedText }),
            lineRange: [line, line],
          },
          cwd,
        );
      } else if (
        event.toolName === "bash" &&
        typeof event.input.command === "string" &&
        VERIFICATION_COMMAND_RE.test(event.input.command)
      ) {
        const output = event.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n");
        verdict = breaker.recordCheck({
          command: event.input.command,
          outcome: event.isError ? "fail" : "pass",
          output,
        });
      }

      if (!verdict || verdict.state === "ok" || !verdict.guidance) return;
      options.onTrip?.(verdict);
      return {
        content: [
          ...event.content,
          { type: "text" as const, text: `\n\n${verdict.guidance}` },
        ],
      };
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

/** Providers bill an image by its pixel size, roughly 1.2K tokens for a typical screenshot; base64 text would overcount it. */
const IMAGE_TOKEN_ESTIMATE = 1_200;

export function estimateTokens(
  messages: readonly { content: unknown }[],
): number {
  let tokens = 0;
  for (const msg of messages) {
    if (typeof msg.content === "string") {
      tokens += msg.content.length / 4;
      continue;
    }
    if (!Array.isArray(msg.content)) {
      tokens += JSON.stringify(msg.content).length / 4;
      continue;
    }
    for (const part of msg.content as readonly { type?: unknown }[]) {
      tokens +=
        part?.type === "image"
          ? IMAGE_TOKEN_ESTIMATE
          : JSON.stringify(part).length / 4;
    }
  }
  return Math.ceil(tokens);
}

/**
 * Prompt size of the last provider request in a saved branch, matching how live
 * turns are counted (input + cache read + cache write). A compaction after that
 * request makes the stored usage stale, so the compacted context is estimated instead.
 */
export function restoredInputTokens(
  session: Pick<RookSessionStore, "getBranch" | "buildContextMessages">,
): number | null {
  const branch = session.getBranch();
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index]!;
    if (entry.type === "compaction") {
      return estimateTokens(session.buildContextMessages());
    }
    if (entry.type !== "message" || entry.message.role !== "assistant") {
      continue;
    }
    const usage = entry.message.usage;
    if (!usage) continue;
    const total =
      usage.input + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
    return total > 0 ? total : null;
  }
  return null;
}

export async function generateRookCompactionSummary(params: {
  adapter: PiAiRuntimeAdapter;
  model: RookModelDescriptor | undefined;
  messages: ReturnType<RookSessionStore["buildContextMessages"]>;
  task: ReturnType<TaskState["snapshot"]>;
  checklist: readonly TaskChecklistItem[];
  memoryIds: readonly string[];
  receipt?: TaskReceiptSummary;
  customInstructions?: string;
}): Promise<string> {
  const lines: string[] = [];
  if (params.receipt) {
    const edited = [
      ...params.receipt.editedFiles,
      ...params.receipt.unattributedFiles,
    ];
    lines.push(
      `Ground truth: edited files: ${edited.length ? edited.join(", ") : "none"}; checks: ${params.receipt.checks.length ? params.receipt.checks.map((check) => `${check.label} ${check.status}`).join("; ") : "none"}; verification: ${params.receipt.verificationStatus}.`,
    );
  }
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
    const history = params.messages.slice(0, -2);
    const transcript = history
      .map(
        (m, index) =>
          `${m.role}: ${extractMessageText(m).slice(0, index >= history.length - RECENT_VERBATIM_MESSAGES ? undefined : 600)}`,
      )
      .filter((l) => l.length > 8)
      .join("\n");
    if (transcript) {
      try {
        let modelSummary = "";
        const stream = params.adapter.stream({
          model: params.model,
          systemPrompt:
            "Summarize this coding session for handoff using exactly these sections: Goal; Edited Files; Verified Facts & Checks; Open Errors; Next Step. Keep exact file paths, line numbers, and error messages. Do not invent facts.",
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
