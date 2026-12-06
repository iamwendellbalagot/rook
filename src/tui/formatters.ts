import type { TaskChecklistItem } from "../pi/task-checklist.js";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { tone } from "./theme.js";

export function safeTerminalText(value: string): string {
  return value
    .replace(/\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1B\\))/g, "")
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, " ")
    .slice(0, 1000);
}

export function formatToolCard(
  name: string,
  summary: string,
  status: "running" | "ok" | "error" | "blocked",
): string {
  const icon = status === "running" ? "▸" : status === "ok" ? "✓" : "×";
  const color =
    status === "ok" ? "green" : status === "error" ? "error" : "muted";
  const detail = summary === name ? "" : `  ${summary}`;
  return `${tone(icon, color, true)}  ${tone(name, "text", true)}${tone(detail, "muted")}`;
}

export function formatTaskChecklist(
  tasks: TaskChecklistItem[],
  width: number,
): string {
  if (!tasks.length || width < 1) return "";
  const completed = tasks.filter((task) => task.status === "completed").length;
  return [
    tone(
      truncateToWidth(`TASKS · ${completed}/${tasks.length}`, width),
      "blue",
      true,
    ),
    ...tasks.map((task) => {
      const marker =
        task.status === "completed"
          ? tone("✓", "green", true)
          : task.status === "in_progress"
            ? tone("›", "amber", true)
            : tone("○", "dim");
      const title = safeTerminalText(task.title).replace(/\s+/g, " ").trim();
      return truncateToWidth(`${marker} ${title}`, width);
    }),
  ].join("\n");
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function formatContextCount(value: number): string {
  return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value);
}

export function compactSessionLabel(value: string): string {
  const normalized = value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return normalized.length > 64 ? `${normalized.slice(0, 61)}…` : normalized;
}
