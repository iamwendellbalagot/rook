import { extname } from "node:path";
import type ts from "typescript-legacy";
import { loadTypeScript } from "../typescript-runtime.js";

const MAX_SYNTAX_CHECK_BYTES = 256 * 1024;
const MAX_DIAGNOSTICS = 3;

const SCRIPT_KIND_BY_EXT: Record<string, "TS" | "TSX" | "JS" | "JSX"> = {
  ".ts": "TS",
  ".mts": "TS",
  ".cts": "TS",
  ".tsx": "TSX",
  ".js": "JS",
  ".mjs": "JS",
  ".cjs": "JS",
  ".jsx": "JSX",
};

/**
 * Fast syntax-only check run immediately after `edit` / `write`. Never runs
 * typechecking or blocks the write; returns concise syntax warnings so the model
 * can self-correct on the very next turn. The TypeScript parser loads on first
 * use for JS/TS files only.
 */
export async function checkFileSyntax(
  filePath: string,
  content: string,
): Promise<string[]> {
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

  const scriptKindName = SCRIPT_KIND_BY_EXT[ext];
  if (!scriptKindName) return [];

  try {
    const ts = await loadTypeScript();
    const sourceFile = ts.createSourceFile(
      filePath,
      content,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind[scriptKindName],
    ) as ts.SourceFile & {
      parseDiagnostics?: readonly ts.Diagnostic[];
    };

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
