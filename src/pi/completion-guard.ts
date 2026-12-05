import type {
  ExtensionAPI,
  InlineExtension,
} from "@earendil-works/pi-coding-agent";
import type { PermissionMode } from "./agent-gateway.js";
import {
  TASK_CHECKLIST_TOOL_NAME,
  type TaskChecklistItem,
} from "./task-checklist.js";
import type { DurableTaskState } from "./task-state.js";

export const COMPLETION_GUARD_TYPE = "rook-completion-guard";
const MAX_CONTINUATIONS = 4;

export interface CompletionGuardOptions {
  getMode: () => PermissionMode;
  getChecklist: () => TaskChecklistItem[];
  getTask: () => DurableTaskState;
  onIncomplete: (notice: string) => void;
}

/** Keeps a Build run going while checklist or task-state items remain, bounded by a cap and a progress check. */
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
        if (!remaining.length) return;
        const stalled =
          continuations > 0 && toolStarts === toolStartsAtLastNudge;
        if (continuations >= MAX_CONTINUATIONS || stalled) {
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
      });
    },
  };
}
