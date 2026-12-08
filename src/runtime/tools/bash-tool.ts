import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Type } from "typebox";
import { defineTool } from "../types.js";
import {
  DEFAULT_SHELL_TIMEOUT,
  MAX_SHELL_COMMAND_LENGTH,
  MAX_SHELL_TIMEOUT,
  shellTimeout,
} from "../../policy/shell-limits.js";
import { runHostCommand } from "../../policy/process-supervisor.js";
import { isCheckCommand } from "../check-command.js";

const MAX_INLINE_OUTPUT_BYTES = 16 * 1024;
const PASSING_CHECK_SUMMARY_BYTES = 2 * 1024;
const PASSING_CHECK_SUMMARY_LINES = 35;
const MAX_HEAD_LINES = 80;
const MAX_TAIL_LINES = 200;
const HEAD_BYTE_BUDGET = Math.floor(MAX_INLINE_OUTPUT_BYTES * 0.25);
const TAIL_BYTE_BUDGET = MAX_INLINE_OUTPUT_BYTES - HEAD_BYTE_BUDGET;

/**
 * Native Rook bash tool built directly on `runHostCommand` (process-supervisor).
 * Uses head + tail truncation so both early compiler/test errors and trailing
 * summaries remain visible, while spilling full output to a log artifact.
 */
export function createNativeBashTool(
  cwd: string,
  options: {
    sandbox?: boolean;
    onArtifact?: (artifact: string) => void | Promise<void>;
  } = {},
) {
  if (options.sandbox === true) {
    throw new Error(
      "Sandboxed Bash was retired; configure host tool permissions explicitly.",
    );
  }

  const baseParameters = Type.Object({
    command: Type.String({
      minLength: 1,
      maxLength: MAX_SHELL_COMMAND_LENGTH,
      description: "Bash command to execute.",
    }),
    timeout: Type.Optional(
      Type.Number({
        exclusiveMinimum: 0,
        maximum: MAX_SHELL_TIMEOUT,
        description: `Timeout in seconds (default ${DEFAULT_SHELL_TIMEOUT}, maximum ${MAX_SHELL_TIMEOUT})`,
      }),
    ),
  });

  return defineTool({
    name: "bash",
    label: "bash",
    promptSnippet: "Run approved terminal commands in build mode.",
    description: `Execute a bash command in the workspace directory. Rook requires Build mode. Commands are checked against configured tool permissions and higher-authority policies. Run bash calls one at a time (chain related checks with && or ;); concurrent bash calls are rejected. Host execution has the user's filesystem and network authority, NOT OS isolation. Output streams live and presentation limits do not kill commands. Timeout defaults to ${DEFAULT_SHELL_TIMEOUT}s; maximum ${MAX_SHELL_TIMEOUT}s.`,
    parameters: baseParameters,
    execute: async (_id, input, signal, onUpdate) => {
      const timeout = shellTimeout(input.timeout);
      const chunks: Buffer[] = [];
      let totalBytes = 0;

      const result = await runHostCommand(input.command, {
        cwd,
        timeout: timeout * 1000,
        onData: (chunk) => {
          chunks.push(chunk);
          totalBytes += chunk.length;
          if (onUpdate) {
            const preview = truncateHeadAndTail(
              Buffer.concat(chunks).toString("utf8"),
            );
            onUpdate({
              content: [{ type: "text", text: preview.text }],
            });
          }
        },
        ...(options.onArtifact ? { onArtifact: options.onArtifact } : {}),
        ...(signal ? { signal } : {}),
      });

      let fullOutput = Buffer.concat(chunks).toString("utf8");
      if (result.outputLimited && result.artifact) {
        fullOutput += `\n[Output limited; command was not killed. Log (up to 2 MiB): ${result.artifact}]\n`;
      }

      const truncated = truncateHeadAndTail(fullOutput);
      const summarizePassing =
        (result.exitCode ?? 0) === 0 &&
        totalBytes > PASSING_CHECK_SUMMARY_BYTES &&
        isCheckCommand(input.command);
      let fullOutputPath: string | undefined = result.artifact;
      if ((truncated.truncated || summarizePassing) && !fullOutputPath) {
        const candidate = join(tmpdir(), `rook-bash-${randomUUID()}.log`);
        try {
          await writeFile(candidate, fullOutput, "utf8");
          await options.onArtifact?.(candidate);
          fullOutputPath = candidate;
        } catch {
          fullOutputPath = undefined;
        }
      }

      if (result.cancelled) {
        const msg = truncated.text
          ? `${truncated.text}\n\nCommand aborted.`
          : "Command aborted.";
        throw new Error(msg);
      }

      if (result.timedOut) {
        const msg = truncated.text
          ? `${truncated.text}\n\nCommand timed out after ${timeout} seconds.`
          : `Command timed out after ${timeout} seconds.`;
        throw new Error(msg);
      }

      let outputText = truncated.text || "(no output)";
      if (summarizePassing && fullOutputPath) {
        const lines = fullOutput.split("\n");
        const tail = lines
          .slice(-PASSING_CHECK_SUMMARY_LINES)
          .join("\n")
          .slice(-PASSING_CHECK_SUMMARY_BYTES);
        outputText = `${tail}\n\n[Passing check output summarized: last ${Math.min(PASSING_CHECK_SUMMARY_LINES, lines.length)} of ${lines.length} lines, ${totalBytes} bytes total. Full output: ${fullOutputPath}]`;
      } else if (truncated.truncated && fullOutputPath) {
        outputText += `\n\n[Showing head+tail (${truncated.shownLines} of ${truncated.totalLines} lines, ${totalBytes} bytes total). Full output: ${fullOutputPath}]`;
      }

      const truncationDetails = truncated.truncated
        ? {
            truncation: {
              truncated: true,
              shownLines: truncated.shownLines,
              totalLines: truncated.totalLines,
              totalBytes,
            },
          }
        : {};

      if (result.exitCode !== 0 && result.exitCode !== null) {
        outputText += `\n\nCommand exited with code ${result.exitCode}`;
        return {
          content: [{ type: "text", text: outputText }],
          isError: true,
          details: {
            exitCode: result.exitCode,
            truncated: truncated.truncated,
            ...truncationDetails,
            ...(fullOutputPath ? { fullOutputPath } : {}),
          },
        };
      }

      return {
        content: [{ type: "text", text: outputText }],
        details: {
          exitCode: result.exitCode ?? 0,
          truncated: truncated.truncated,
          ...truncationDetails,
          ...(fullOutputPath ? { fullOutputPath } : {}),
        },
      };
    },
  });
}

export function truncateHeadAndTail(text: string): {
  text: string;
  truncated: boolean;
  shownLines: number;
  totalLines: number;
} {
  const lines = text.split("\n");
  const totalLines = lines.length;

  if (
    totalLines <= MAX_HEAD_LINES + MAX_TAIL_LINES &&
    Buffer.byteLength(text, "utf8") <= MAX_INLINE_OUTPUT_BYTES
  ) {
    return {
      text,
      truncated: false,
      shownLines: totalLines,
      totalLines,
    };
  }

  // Handle single-line or few-line giant payloads cleanly within MAX_INLINE_OUTPUT_BYTES.
  if (totalLines <= 3) {
    const headStr = Buffer.from(text, "utf8")
      .subarray(0, HEAD_BYTE_BUDGET)
      .toString("utf8");
    const tailStr = Buffer.from(text, "utf8")
      .subarray(-TAIL_BYTE_BUDGET)
      .toString("utf8");
    return {
      text: `${headStr}\n... [output truncated to head+tail] ...\n${tailStr}`,
      truncated: true,
      shownLines: totalLines,
      totalLines,
    };
  }

  const headTarget = Math.min(MAX_HEAD_LINES, lines.length);
  const head: string[] = [];
  let headBytes = 0;
  for (let i = 0; i < headTarget; i++) {
    const line = capBashLine(lines[i]!, HEAD_BYTE_BUDGET);
    const lineBytes = Buffer.byteLength(line, "utf8") + 1;
    if (headBytes + lineBytes > HEAD_BYTE_BUDGET && head.length > 0) break;
    head.push(line);
    headBytes += lineBytes;
  }

  const tailMinIndex = head.length;
  const tailStartCandidate = Math.max(
    tailMinIndex,
    lines.length - MAX_TAIL_LINES,
  );
  const tail: string[] = [];
  let tailBytes = 0;
  for (let i = lines.length - 1; i >= tailStartCandidate; i--) {
    const line = capBashLine(lines[i]!, TAIL_BYTE_BUDGET);
    const lineBytes = Buffer.byteLength(line, "utf8") + 1;
    if (tailBytes + lineBytes > TAIL_BYTE_BUDGET && tail.length > 0) break;
    tail.push(line);
    tailBytes += lineBytes;
  }
  tail.reverse();

  const omittedLines = Math.max(0, totalLines - head.length - tail.length);
  if (omittedLines === 0) {
    const combined = [...head, ...tail].join("\n");
    if (Buffer.byteLength(combined, "utf8") <= MAX_INLINE_OUTPUT_BYTES) {
      return {
        text: combined,
        truncated: false,
        shownLines: head.length + tail.length,
        totalLines,
      };
    }
    const trimmedTail = tail.slice(Math.max(1, Math.floor(tail.length / 2)));
    return {
      text: `${head.slice(0, Math.max(1, Math.floor(head.length / 2))).join("\n")}\n... [output truncated] ...\n${trimmedTail.join("\n")}`,
      truncated: true,
      shownLines: head.length + trimmedTail.length,
      totalLines,
    };
  }

  const marker = `... [${omittedLines} lines omitted] ...`;
  return {
    text: `${head.join("\n")}\n${marker}\n${tail.join("\n")}`,
    truncated: true,
    shownLines: head.length + tail.length,
    totalLines,
  };
}

function capBashLine(line: string, maxBytes: number): string {
  if (Buffer.byteLength(line, "utf8") <= maxBytes) return line;
  return `${Buffer.from(line, "utf8")
    .subarray(0, maxBytes - 64)
    .toString("utf8")}… [line truncated]`;
}
