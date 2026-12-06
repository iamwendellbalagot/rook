import { extname } from "node:path";
import ts from "typescript-legacy";

const MAX_SYNTAX_CHECK_BYTES = 256 * 1024;
const MAX_DIAGNOSTICS = 3;

const SCRIPT_KIND_BY_EXT: Record<string, ts.ScriptKind> = {
  ".ts": ts.ScriptKind.TS,
  ".mts": ts.ScriptKind.TS,
  ".cts": ts.ScriptKind.TS,
  ".tsx": ts.ScriptKind.TSX,
  ".js": ts.ScriptKind.JS,
  ".mjs": ts.ScriptKind.JS,
  ".cjs": ts.ScriptKind.JS,
  ".jsx": ts.ScriptKind.JSX,
};

/**
 * Fast (<50 ms) syntax-only check run immediately after `edit` / `write`.
 * Never runs typechecking or blocks the write; returns concise syntax warnings
 * so the model can self-correct on the very next turn.
 */
export function checkFileSyntax(
  filePath: string,
  content: string,
): string[] {
  if (Buffer.byteLength(content, "utf8") > MAX_SYNTAX_CHECK_BYTES) {
    return [];
  }

  const ext = extname(filePath).toLowerCase();
  if (ext === ".json") {
    try {
      JSON.parse(content);
      return [];
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return [msg];
    }
  }

  const scriptKind = SCRIPT_KIND_BY_EXT[ext];
  if (!scriptKind) return [];

  try {
    const sourceFile = ts.createSourceFile(
      filePath,
      content,
      ts.ScriptTarget.Latest,
      true,
      scriptKind,
    ) as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] };

    const diagnostics = sourceFile.parseDiagnostics ?? [];
    if (!diagnostics.length) return [];

    return diagnostics.slice(0, MAX_DIAGNOSTICS).map((diag) => {
      const message = ts.flattenDiagnosticMessageText(diag.messageText, " ");
      if (diag.start !== undefined) {
        const pos = sourceFile.getLineAndCharacterOfPosition(diag.start);
        return `line ${pos.line + 1}:${pos.character + 1}: ${message}`;
      }
      return message;
    });
  } catch {
    return [];
  }
}
