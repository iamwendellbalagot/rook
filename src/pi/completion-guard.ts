import type { ExtensionAPI, InlineExtension } from "../runtime/types.js";
import type { ProjectRecipeHint } from "../repo/project-recipes.js";
import type { PermissionMode } from "./agent-gateway.js";
import {
  TASK_CHECKLIST_TOOL_NAME,
  type TaskChecklistItem,
} from "./task-checklist.js";
import type { TaskReceipt } from "./task-receipt.js";
import type { DurableTaskState } from "./task-state.js";

export const COMPLETION_GUARD_TYPE = "rook-completion-guard";
const MAX_CONTINUATIONS = 4;

export interface CompletionGuardOptions {
  getMode: () => PermissionMode;
  getChecklist: () => TaskChecklistItem[];
  getTask: () => DurableTaskState;
  getReceipt?: () => TaskReceipt | undefined;
  getVerifyBeforeSettle?: () => boolean;
  getMaxContinuations?: () => number;
  getRecipeHints?: () => readonly ProjectRecipeHint[];
  onIncomplete: (notice: string) => void;
}

/** Keeps a Build run going while checklist, task-state, or unverified-edit items remain, bounded by a cap and a progress check. */
export function createCompletionGuardExtension(
  options: CompletionGuardOptions,
): InlineExtension {
  return {
    name: "rook-completion-guard",
    factory(pi: ExtensionAPI) {
      let continuations = 0;
      let toolStarts = 0;
      let toolStartsAtLastNudge = -1;
      pi.on("before_agent_start", (event) => {
        if (event.messageType !== "user") return;
        continuations = 0;
        toolStarts = 0;
        toolStartsAtLastNudge = -1;
      });
      pi.on("tool_execution_start", (event) => {
        if (event.toolName !== TASK_CHECKLIST_TOOL_NAME) toolStarts++;
      });
      pi.on("agent_before_settle", (event) => {
        if (
          options.getMode() !== "build" ||
          event.outcome !== "completed" ||
          event.context.pendingMessages.length
        )
          return;
        const task = options.getTask();
        if (task.status === "paused" || task.blockers.length) return;
        const remaining = [
          ...options
            .getChecklist()
            .filter((item) => item.status !== "completed")
            .map((item) => item.title),
          ...(task.status === "active" ? task.remaining : []),
        ];
        const stalled =
          continuations > 0 && toolStarts === toolStartsAtLastNudge;
        const maxContinuations =
          options.getMaxContinuations?.() ?? MAX_CONTINUATIONS;

        if (remaining.length) {
          if (continuations >= maxContinuations || stalled) {
            options.onIncomplete(
              `Stopped with unfinished items: ${remaining.join("; ")}`,
            );
            return;
          }
          continuations++;
          toolStartsAtLastNudge = toolStarts;
          return {
            entries: [
              {
                type: "custom_message",
                customType: COMPLETION_GUARD_TYPE,
                content: `Unfinished items remain:\n${remaining.map((item) => `- ${item}`).join("\n")}\nContinue with the next incomplete item now. If an item is already done, update rook_todo or rook_task to completed. If genuinely blocked or user input is required, record the blocker with rook_task, set status to paused, and explain what is needed.`,
                display: false,
              },
            ],
            continue: true,
          };
        }

        if (options.getVerifyBeforeSettle?.() === false) return;
        const summary = options.getReceipt?.()?.summary();
        if (
          !summary ||
          (summary.verificationStatus !== "unverified" &&
            summary.verificationStatus !== "stale" &&
            summary.verificationStatus !== "failed")
        ) {
          return;
        }

        const edited = [...summary.editedFiles, ...summary.unattributedFiles]
          .slice(0, 6)
          .join(", ");
        const failedLabels = summary.checks
          .filter((c) => c.status === "failed" || c.status === "incomplete")
          .map((c) => c.label);
        const incompleteReason =
          summary.verificationStatus === "failed"
            ? `Stopped with failing checks: ${failedLabels.join(", ") || "check failed"}`
            : summary.verificationStatus === "stale"
              ? `Stopped with stale checks after later edits (${edited || "workspace modified"})`
              : `Stopped with unverified workspace edits (${edited || "workspace modified"})`;

        if (continuations >= maxContinuations || stalled) {
          options.onIncomplete(incompleteReason);
          return;
        }

        continuations++;
        toolStartsAtLastNudge = toolStarts;
        const recipes = options.getRecipeHints?.() ?? [];
        const recipeHint = recipes.length
          ? `\nProject verification recipes (.laplace/recipes.toml): ${recipes
              .slice(0, 6)
              .map((r) => `${r.name}: \`${r.command}\``)
              .join("; ")}.`
          : "";
        const issue =
          summary.verificationStatus === "failed"
            ? `Verification check failed (${failedLabels.join(", ") || "see output"}). Fix the failure and rerun verification before finishing.`
            : summary.verificationStatus === "stale"
              ? `Earlier verification checks are stale because files changed afterward (${edited || "workspace modified"}). Rerun focused verification checks now.`
              : `Workspace files were modified (${edited || "workspace modified"}) without any recognized verification check run. Run a focused check (typecheck/lint/test) now to verify your changes.`;

        return {
          entries: [
            {
              type: "custom_message",
              customType: COMPLETION_GUARD_TYPE,
              content: `${issue}${recipeHint}\nDo not install packages, create virtualenvs or environments, or install toolchains to make verification run unless the user asked for that. If a check cannot run because something is missing, report the missing tool or module, record the blocker with rook_task, set status to paused, and report what could not be verified.`,
              display: false,
            },
          ],
          continue: true,
        };
      });
    },
  };
}
