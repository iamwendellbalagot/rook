import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { AgentEvent } from "./agent-gateway.js";
import { TASK_CHECKLIST_TOOL_NAME } from "./task-checklist.js";
import { formatAgentError } from "./errors.js";
import {
  bounded,
  countDiffLines,
  OUTPUT_VISIBLE_TOOLS,
  oneLine,
  redactedArgsJson,
  resultText,
  stringArg,
} from "./tool-detail.js";

export function adaptPiEvent(event: AgentSessionEvent): AgentEvent[] {
  switch (event.type) {
    case "message_start":
      return event.message.role === "assistant"
        ? [{ type: "model_request_started" }]
        : [];
    case "message_update":
      return event.assistantMessageEvent.type === "text_delta"
        ? [{ type: "text_delta", text: event.assistantMessageEvent.delta }]
        : [];
    case "message_end": {
      if (event.message.role !== "assistant") return [];
      const text = event.message.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("");
      const mapped: AgentEvent[] = [];
      if (text)
        mapped.push({
          type: "message_complete",
          text,
          stopReason: event.message.stopReason,
        });
      if (event.message.usage) {
        mapped.push({
          type: "usage",
          inputTokens:
            event.message.usage.input +
            (event.message.usage.cacheRead ?? 0) +
            (event.message.usage.cacheWrite ?? 0),
          outputTokens: event.message.usage.output,
          stopReason: event.message.stopReason,
        });
      }
      if (event.message.stopReason === "error") {
        mapped.push({
          type: "error",
          message: formatAgentError(
            event.message.errorMessage ?? "The model request failed.",
          ),
        });
      }
      return mapped;
    }
    case "tool_execution_start":
      if (event.toolName === TASK_CHECKLIST_TOOL_NAME) return [];
      return [
        {
          type: "tool_started",
          id: event.toolCallId,
          name: event.toolName,
          summary: summarizeTool(event.toolName, event.args),
          ...startDetail(event.toolName, event.args),
        },
      ];
    case "tool_execution_end": {
      if (event.toolName === TASK_CHECKLIST_TOOL_NAME) return [];
      const { durationMs } = event as unknown as { durationMs?: unknown };
      return [
        {
          type: "tool_finished",
          id: event.toolCallId,
          status: event.isError ? "error" : "ok",
          ...(typeof durationMs === "number" ? { durationMs } : {}),
          ...(event.isError && event.toolName === "rook_inspect"
            ? { error: inspectionError(event.result) }
            : {}),
          ...finishDetail(event.toolName, event.result, event.isError),
        },
      ];
    }
    case "agent_settled":
      return [{ type: "run_settled", aborted: event.aborted }];
    default:
      return [];
  }
}

function summarizeTool(name: string, args: unknown): string {
  if (!args || typeof args !== "object") return name;
  if (name === "rook_inspect") {
    const action = (args as Record<string, unknown>).action;
    return typeof action === "string" ? action : name;
  }
  if (name === "bash") return oneLine(stringArg(args, "command") ?? name);
  const path = stringArg(args, "path");
  if (name === "grep" || name === "find") {
    const pattern = stringArg(args, "pattern");
    return (
      [pattern && oneLine(pattern, 120), path && `in ${path}`]
        .filter(Boolean)
        .join(" ") || name
    );
  }
  if (name === "ls") return path ?? ".";
  return path ?? name;
}

type StartDetail = Partial<Extract<AgentEvent, { type: "tool_started" }>>;
type FinishDetail = Partial<Extract<AgentEvent, { type: "tool_finished" }>>;

function startDetail(name: string, args: unknown): StartDetail {
  if (name === "rook_inspect" || name === "edit") return {};
  if (name === "bash") {
    const command = stringArg(args, "command");
    if (command === undefined) return {};
    const shown = bounded(`$ ${command}`);
    return { detail: shown.text, truncated: shown.truncated };
  }
  if (name === "write") {
    const content = stringArg(args, "content");
    if (content === undefined) return {};
    const lines = content.split("\n");
    const shown = bounded(lines.map((line) => `+ ${line}`).join("\n"));
    return {
      diff: shown.text,
      addedLines: lines.length,
      truncated: shown.truncated,
    };
  }
  const shown = bounded(redactedArgsJson(args));
  return shown.text ? { detail: shown.text, truncated: shown.truncated } : {};
}

function finishDetail(
  name: string,
  result: unknown,
  isError: boolean,
): FinishDetail {
  if (name === "rook_inspect") return {};
  const out: FinishDetail = {};
  let truncated = false;
  const diffSource =
    name === "edit"
      ? (result as { details?: { diff?: unknown } } | undefined)?.details?.diff
      : undefined;
  if (typeof diffSource === "string") {
    const shown = bounded(diffSource);
    out.diff = shown.text;
    Object.assign(out, countDiffLines(diffSource));
    truncated ||= shown.truncated;
  }
  // A successful edit or write already shows its diff; its confirmation text is noise.
  const quietSuccess = (name === "edit" || name === "write") && !isError;
  if (OUTPUT_VISIBLE_TOOLS.has(name) && !quietSuccess) {
    const text = resultText(result);
    if (text) {
      const shown = bounded(text);
      out.output = shown.text;
      truncated ||= shown.truncated;
    }
  }
  if (truncated) out.truncated = true;
  return out;
}

function inspectionError(result: unknown): string {
  // Categorize errors without exposing raw tool output or repository contents.
  const text = JSON.stringify(result) ?? "";
  if (/Revision must/.test(text))
    return "Use HEAD, HEAD~N, HEAD^N, or a commit hash.";
  if (/safe repository-relative path/.test(text))
    return "Use a safe repository-relative file path.";
  if (/files only/.test(text)) return "Expected a file, not a directory.";
  if (/not a git repository/i.test(text))
    return "This workspace is not a Git repository.";
  if (
    /invalid object|bad object|does not exist|not exist|unknown revision/i.test(
      text,
    )
  )
    return "Revision or file was not found.";
  return "Git inspection failed; check action, revision, and path.";
}
