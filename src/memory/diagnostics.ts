import { fingerprintErrorOutput } from "plyth-core";

export interface ErrorSignature {
  summaryLine: string;
  diagnosticBlock: string;
  fingerprint: string;
}

const ANSI_ESCAPE_RE = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1B\\))/g;

const NOISE_LINE_RE =
  /^\s*(?:Compiling\s+\S+|Checking\s+\S+|Finished\s+`|Running\s+`|>[^\s].*@(?:test|build|lint|typecheck)|RUN\s+v\d|\+\s|at\s+.+\(\S+:\d+:\d+\)|at\s+\S+:\d+:\d+|Traceback \(most recent call last\):|\^+~*)\s*$/i;

const GENERIC_CARGO_TAIL_RE = /^\s*error:\s+could not compile\b/i;

/**
 * Extracts the highest-signal diagnostic message from multi-line command
 * output regardless of whether it appears on line 1, mid-log, or the last line,
 * and computes a stable plyth-core error fingerprint.
 */
export function extractErrorSignature(rawOutput: string): ErrorSignature {
  const clean = rawOutput.replace(ANSI_ESCAPE_RE, "").replace(/\r\n?/g, "\n");
  const lines = clean
    .split("\n")
    .map((line) => line.replace(/\s+$/, ""))
    .filter((line) => line.trim().length > 0);

  if (lines.length === 0) {
    const empty = "(command failed with empty output)";
    return {
      summaryLine: empty,
      diagnosticBlock: empty,
      fingerprint: fingerprintErrorOutput(empty),
    };
  }

  let bestIndex = -1;
  let bestScore = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (NOISE_LINE_RE.test(line)) continue;
    const score = scoreDiagnosticLine(line, i, lines.length);
    // Use >= so among equally specific lines (e.g., Python nested exceptions or
    // repeated tail errors), the later/final diagnostic wins.
    if (score >= bestScore) {
      bestScore = score;
      bestIndex = i;
    }
  }

  if (bestIndex === -1) {
    bestIndex = lines.length - 1;
  }

  const summaryLine = truncateLine(lines[bestIndex]!.trim(), 220);
  const start = Math.max(0, bestIndex - 1);
  const end = Math.min(lines.length, bestIndex + 3);
  const diagnosticBlock = lines
    .slice(start, end)
    .filter((line) => !NOISE_LINE_RE.test(line))
    .join("\n")
    .slice(0, 1_500);

  return {
    summaryLine,
    diagnosticBlock: diagnosticBlock || summaryLine,
    fingerprint: fingerprintErrorOutput(diagnosticBlock || summaryLine),
  };
}

function scoreDiagnosticLine(
  line: string,
  index: number,
  total: number,
): number {
  const trimmed = line.trim();
  const tailBias = index / Math.max(1, total);

  if (/^(?:\S+:\d+:\d+:\s*)?error\s*\[E\d+\]:/i.test(trimmed)) {
    return 100 - tailBias * 0.1;
  }
  if (/\berror\s+TS\d+:/i.test(trimmed)) {
    return 95 - tailBias * 0.1;
  }
  if (/^[A-Za-z_][\w.]*(?:Error|Exception|Interrupt):\s+.+/.test(trimmed)) {
    // Prefer the final exception line (e.g., Python tracebacks place root cause last).
    return 90 + tailBias;
  }
  if (
    /^(?:FAIL|AssertionError|TypeError|ReferenceError|SyntaxError)\b/.test(
      trimmed,
    )
  ) {
    return 85 + tailBias * 0.5;
  }
  if (
    /\b(?:ERR_[A-Z_]+|ENOENT|EACCES|ECONNREFUSED|ELIFECYCLE)\b/.test(trimmed)
  ) {
    return 80 + tailBias * 0.5;
  }
  if (/^(?:error|fatal|panic(?:ked)?):\s+/i.test(trimmed)) {
    return GENERIC_CARGO_TAIL_RE.test(trimmed) ? 20 : 75 + tailBias * 0.2;
  }
  if (
    /\b(?:error|failed|failure|panic|not found|permission denied|cannot find|missing)\b/i.test(
      trimmed,
    )
  ) {
    return 50 + tailBias * 5;
  }
  return 10 + tailBias * 5;
}

function truncateLine(line: string, maxLength: number): string {
  if (line.length <= maxLength) return line;
  return `${line.slice(0, maxLength - 1)}…`;
}
