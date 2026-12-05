import { redactCredentials } from "./errors.js";

export const MAX_TOOL_DETAIL_CHARS = 6000;
export const MAX_TOOL_DETAIL_LINES = 120;

/** Built-in Pi tools whose output is safe to show in the Rook Dock. */
export const OUTPUT_VISIBLE_TOOLS = new Set([
  "bash",
  "read",
  "grep",
  "find",
  "ls",
  "edit",
  "write",
]);

const SECRET_KEY = /secret|token|password|authorization|api.?key|credential/i;

export function bounded(text: string): { text: string; truncated: boolean } {
  const clean = text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
  const redacted = redactCredentials(clean);
  const lines = redacted.split("\n");
  let value = lines.slice(0, MAX_TOOL_DETAIL_LINES).join("\n");
  let truncated = lines.length > MAX_TOOL_DETAIL_LINES;
  if (value.length > MAX_TOOL_DETAIL_CHARS) {
    value = value.slice(0, MAX_TOOL_DETAIL_CHARS);
    truncated = true;
  }
  return { text: value, truncated };
}

export function oneLine(text: string, max = 160): string {
  const flat = redactCredentials(text).replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function stringArg(args: unknown, key: string): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const value = (args as Record<string, unknown>)[key];
  return typeof value === "string" ? value : undefined;
}

export function redactedArgsJson(args: unknown): string {
  const visit = (value: unknown, key = "", depth = 0): unknown => {
    if (SECRET_KEY.test(key)) return "[redacted]";
    if (typeof value === "string") return value.slice(0, 2000);
    if (!value || typeof value !== "object") return value;
    if (depth >= 5) return "[truncated]";
    if (Array.isArray(value))
      return value.slice(0, 20).map((item) => visit(item, "", depth + 1));
    return Object.fromEntries(
      Object.entries(value)
        .slice(0, 20)
        .map(([name, item]) => [name, visit(item, name, depth + 1)]),
    );
  };
  try {
    return JSON.stringify(visit(args), null, 2) ?? "";
  } catch {
    return "";
  }
}

/** Text content of a Pi tool result, ignoring non-text parts. */
export function resultText(result: unknown): string {
  if (!result || typeof result !== "object") return "";
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      part &&
      typeof part === "object" &&
      (part as { type?: unknown }).type === "text" &&
      typeof (part as { text?: unknown }).text === "string"
        ? (part as { text: string }).text
        : "",
    )
    .filter(Boolean)
    .join("\n");
}

/** Count `+`/`-` lines in a display diff, skipping unified file headers. */
export function countDiffLines(diff: string): {
  addedLines: number;
  removedLines: number;
} {
  let addedLines = 0;
  let removedLines = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) addedLines++;
    if (line.startsWith("-") && !line.startsWith("---")) removedLines++;
  }
  return { addedLines, removedLines };
}
