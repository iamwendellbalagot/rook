import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { defineTool } from "../runtime/types.js";
import { Type } from "typebox";
import {
  extractFileImports,
  extractFileSymbols,
  isSensitiveRelativePath,
  isWithinRoot,
  listSafeSourceFiles,
  MAX_INDEXED_FILES,
  normalizeRepoRelative,
  type CodebaseIndex,
  type CodebaseMapResultItem,
} from "../memory/codebase-index.js";

const MAX_FILE_BYTES = 128 * 1024;
const MAX_TOTAL_BYTES = 4 * 1024 * 1024;
const MAX_OUTPUT_CHARS = 12 * 1024;
const MAX_RESULTS = 40;

export function createWorkspaceMapTool(
  cwd: string,
  codebaseIndex?: CodebaseIndex,
) {
  return defineTool({
    name: "rook_map",
    label: "Map workspace symbols (read-only)",
    description:
      "Build a bounded, on-demand map of source files and top-level symbols to orient repository work. An optional query ranks relevant paths and symbols. It skips credentials, dependencies, generated output, links, binaries, and oversized files; it does not emit source contents.",
    promptSnippet:
      "Use rook_map for a compact repository structure/symbol overview when relevant context is not obvious.",
    parameters: Type.Object(
      {
        query: Type.Optional(Type.String({ maxLength: 200 })),
        path: Type.Optional(Type.String({ maxLength: 1024 })),
        limit: Type.Optional(
          Type.Integer({ minimum: 1, maximum: MAX_RESULTS }),
        ),
      },
      { additionalProperties: false },
    ),
    execute: async (_id, input) => {
      const root = await realpath(cwd);
      const requested = input.path ?? ".";
      if (isAbsolute(requested) || requested.split(/[\\/]+/).includes("..")) {
        throw new Error("Map paths must stay within the workspace.");
      }
      const target = resolve(root, requested);
      const relRequested = normalizeRepoRelative(relative(root, target));
      if (
        !isWithinRoot(root, target) ||
        isSensitiveRelativePath(relRequested)
      ) {
        throw new Error("Map path is outside the safe workspace scope.");
      }
      const targetInfo = await lstat(target);
      if (targetInfo.isSymbolicLink() || (await realpath(target)) !== target) {
        throw new Error("Symbolic links are not mapped.");
      }

      const limit = input.limit ?? 30;
      let items: CodebaseMapResultItem[];
      let totalMapped: number;
      let truncatedSource = false;

      if (codebaseIndex && codebaseIndex.size > 0) {
        const res = codebaseIndex.queryMap({
          ...(input.query ? { query: input.query } : {}),
          ...(relRequested && relRequested !== "."
            ? { pathPrefix: relRequested }
            : {}),
          limit,
        });
        items = res.items;
        totalMapped = res.total;
      } else {
        const candidates = await listSafeSourceFiles(root, target);
        truncatedSource = candidates.length >= MAX_INDEXED_FILES;
        const mapped = await scanWorkspaceFiles(root, candidates);
        const queryTerms = (input.query ?? "")
          .toLocaleLowerCase()
          .split(/[^\p{L}\p{N}_$]+/u)
          .filter((term) => term.length > 1)
          .slice(0, 12);
        for (const file of mapped) {
          const pathLower = file.path.toLocaleLowerCase();
          const symbolsLower = file.symbols.join(" ").toLocaleLowerCase();
          file.score =
            queryTerms.reduce(
              (score, term) =>
                score +
                (pathLower.includes(term) ? 5 : 0) +
                (symbolsLower.includes(term) ? 4 : 0),
              0,
            ) + file.importedBy;
        }
        mapped.sort(
          (a, b) =>
            b.score - a.score ||
            b.importedBy - a.importedBy ||
            a.path.localeCompare(b.path),
        );
        totalMapped = mapped.length;
        items = mapped.slice(0, limit);
      }

      const lines = items.map((file) => {
        const declarations = file.symbols.length
          ? file.symbols.slice(0, 8).join(", ")
          : "(no top-level symbols detected)";
        return `- ${file.path}${file.importedBy ? ` · ${file.importedBy} internal importers` : ""}\n  ${declarations}`;
      });
      const text = lines.length
        ? `Workspace map${input.query ? ` for “${safeText(input.query)}”` : ""} (${lines.length} of ${totalMapped} source files):\n${lines.join("\n")}`
        : "No safe source files were found to map.";
      return {
        content: [
          { type: "text" as const, text: text.slice(0, MAX_OUTPUT_CHARS) },
        ],
        details: {
          mappedFiles: totalMapped,
          listedFiles: lines.length,
          truncated: truncatedSource || totalMapped > limit,
        },
      };
    },
  });
}

async function scanWorkspaceFiles(
  root: string,
  paths: string[],
): Promise<CodebaseMapResultItem[]> {
  const importedBy = new Map<string, number>();
  const sources: { path: string; content: string; symbols: string[] }[] = [];
  let bytesRead = 0;
  const knownPaths = new Set(paths.map(normalizeRepoRelative));

  for (const rawPath of paths.slice(0, MAX_INDEXED_FILES)) {
    const path = normalizeRepoRelative(rawPath);
    if (isSensitiveRelativePath(path)) continue;
    const absolute = resolve(root, path);
    try {
      const info = await lstat(absolute);
      if (
        info.isSymbolicLink() ||
        !info.isFile() ||
        info.size > MAX_FILE_BYTES ||
        bytesRead + info.size > MAX_TOTAL_BYTES ||
        (await realpath(absolute)) !== absolute
      ) {
        continue;
      }
      const content = await readFile(absolute, "utf8");
      if (content.includes("\0")) continue;
      bytesRead += info.size;
      const symbols = extractFileSymbols(content, path);
      sources.push({ path, content, symbols });
    } catch {
      // A file may disappear or become unreadable during the bounded scan.
    }
  }
  for (const source of sources) {
    for (const imported of extractFileImports(
      source.content,
      source.path,
      knownPaths,
    )) {
      importedBy.set(imported, (importedBy.get(imported) ?? 0) + 1);
    }
  }
  return sources.map((source) => ({
    path: source.path.split(sep).join("/"),
    symbols: source.symbols,
    importedBy: importedBy.get(source.path) ?? 0,
    score: 0,
  }));
}

function safeText(value: string): string {
  return value.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ");
}
