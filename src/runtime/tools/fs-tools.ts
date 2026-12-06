import {
  mkdir,
  readdir,
  readFile,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { Type } from "typebox";
import { defineTool, type RookToolDefinition } from "../types.js";

const DEFAULT_READ_LINES = 2000;
const MAX_READ_BYTES = 50 * 1024;
const MAX_FIND_RESULTS = 200;
const MAX_LS_ENTRIES = 500;
const MAX_FIND_DEPTH = 12;

const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

const SKIPPED_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  ".nuxt",
  "dist",
  "target",
  ".venv",
  "__pycache__",
]);

function resolveToolPath(cwd: string, rawPath?: string): string {
  if (!rawPath || rawPath === ".") return resolve(cwd);
  if (rawPath === "~") return homedir();
  if (rawPath.startsWith("~/")) return resolve(homedir(), rawPath.slice(2));
  return isAbsolute(rawPath) ? resolve(rawPath) : resolve(cwd, rawPath);
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 4096));
  for (let i = 0; i < sample.length; i++) {
    if (sample[i] === 0) return true;
  }
  return false;
}

function globToRegExp(pattern: string): RegExp {
  let regex = "^";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        i += 2;
        if (pattern[i] === "/") {
          i++;
          regex += "(?:.*/)?";
        } else {
          regex += ".*";
        }
      } else {
        i++;
        regex += "[^/]*";
      }
    } else if (ch === "?") {
      i++;
      regex += "[^/]";
    } else if ("\\^$+?.()|[]{}".includes(ch)) {
      i++;
      regex += `\\${ch}`;
    } else {
      i++;
      regex += ch;
    }
  }
  regex += "$";
  return new RegExp(regex);
}

function createUnifiedDiff(
  displayPath: string,
  oldContent: string,
  newContent: string,
): { diff: string; firstChangedLine: number } {
  const oldLines = oldContent.split("\n");
  const newLines = newContent.split("\n");

  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix++;
  }

  let oldEnd = oldLines.length - 1;
  let newEnd = newLines.length - 1;
  while (
    oldEnd >= prefix &&
    newEnd >= prefix &&
    oldLines[oldEnd] === newLines[newEnd]
  ) {
    oldEnd--;
    newEnd--;
  }

  const contextBefore = Math.max(0, prefix - 3);
  const contextAfterOld = Math.min(oldLines.length - 1, oldEnd + 3);
  const contextAfterNew = Math.min(newLines.length - 1, newEnd + 3);

  const oldCount = contextAfterOld - contextBefore + 1;
  const newCount = contextAfterNew - contextBefore + 1;
  const header = [
    `--- a/${displayPath}`,
    `+++ b/${displayPath}`,
    `@@ -${contextBefore + 1},${oldCount} +${contextBefore + 1},${newCount} @@`,
  ];

  const body: string[] = [];
  for (let i = contextBefore; i < prefix; i++) {
    body.push(` ${oldLines[i]}`);
  }
  for (let i = prefix; i <= oldEnd; i++) {
    body.push(`-${oldLines[i]}`);
  }
  for (let i = prefix; i <= newEnd; i++) {
    body.push(`+${newLines[i]}`);
  }
  for (let i = oldEnd + 1; i <= contextAfterOld; i++) {
    body.push(` ${oldLines[i]}`);
  }

  return {
    diff: [...header, ...body].join("\n"),
    firstChangedLine: prefix + 1,
  };
}

export function createReadTool(cwd: string): RookToolDefinition {
  return defineTool({
    name: "read",
    label: "Read file",
    description:
      "Read the contents of a file. Supports text files (with optional 1-based offset and limit) and common image formats.",
    promptSnippet: "Read file contents by path with optional line range.",
    parameters: Type.Object({
      path: Type.String({ description: "Path to the file to read." }),
      offset: Type.Optional(
        Type.Integer({
          minimum: 1,
          description: "1-based starting line number.",
        }),
      ),
      limit: Type.Optional(
        Type.Integer({
          minimum: 1,
          description: "Maximum number of lines to read.",
        }),
      ),
    }),
    execute: async (_id, params) => {
      const target = resolveToolPath(cwd, params.path);
      const buf = await readFile(target);
      const ext = extname(target).toLowerCase();
      const mimeType = IMAGE_MIME[ext];
      if (mimeType) {
        return {
          content: [
            { type: "text", text: `Read image file [${mimeType}]` },
            { type: "image", data: buf.toString("base64"), mimeType },
          ],
        };
      }
      if (isBinaryBuffer(buf)) {
        return {
          content: [
            {
              type: "text",
              text: `[Binary file (${buf.length} bytes); cannot display as text.]`,
            },
          ],
        };
      }

      const allLines = buf.toString("utf8").split("\n");
      const startLine = Math.max(1, params.offset ?? 1);
      const maxLines = params.limit ?? DEFAULT_READ_LINES;
      if (startLine > allLines.length) {
        return {
          content: [
            {
              type: "text",
              text: `Offset ${startLine} is beyond end of file (${allLines.length} lines total).`,
            },
          ],
        };
      }

      const selected: string[] = [];
      let bytes = 0;
      let truncated = false;
      const startIndex = startLine - 1;
      const endLimit = Math.min(allLines.length, startIndex + maxLines);

      for (let i = startIndex; i < endLimit; i++) {
        const line = allLines[i] ?? "";
        const lineBytes = Buffer.byteLength(line, "utf8") + 1;
        if (bytes + lineBytes > MAX_READ_BYTES && selected.length > 0) {
          truncated = true;
          break;
        }
        selected.push(line);
        bytes += lineBytes;
      }

      const lastReadLine = startIndex + selected.length;
      const moreLines = lastReadLine < allLines.length;
      let text = selected.join("\n");
      if (truncated || moreLines) {
        text += `\n\n[Showing lines ${startLine}-${lastReadLine} of ${allLines.length}. Use offset=${lastReadLine + 1} to continue.]`;
      }

      return {
        content: [{ type: "text", text }],
        details: {
          path: params.path,
          startLine,
          endLine: lastReadLine,
          totalLines: allLines.length,
          truncated: truncated || moreLines,
        },
      };
    },
  });
}

export function createEditTool(cwd: string): RookToolDefinition {
  return defineTool({
    name: "edit",
    label: "Edit file",
    description:
      "Replace an exact unique substring in a file. oldText must match the file content verbatim and appear exactly once.",
    promptSnippet: "Make targeted surgical edits to an existing file.",
    parameters: Type.Object({
      path: Type.String({ description: "Path to the file to edit." }),
      oldText: Type.String({
        description: "Exact text to find and replace (must be unique).",
      }),
      newText: Type.String({
        description: "Replacement text.",
      }),
    }),
    execute: async (_id, params) => {
      const target = resolveToolPath(cwd, params.path);
      const original = await readFile(target, "utf8");
      const firstIndex = original.indexOf(params.oldText);
      if (firstIndex === -1) {
        throw new Error(
          `Could not find the exact oldText in ${params.path}. Verify whitespace and context.`,
        );
      }
      const secondIndex = original.indexOf(
        params.oldText,
        firstIndex + Math.max(1, params.oldText.length),
      );
      if (secondIndex !== -1) {
        throw new Error(
          `Found multiple occurrences of oldText in ${params.path}. Include more surrounding context to make the match unique.`,
        );
      }

      const updated =
        original.slice(0, firstIndex) +
        params.newText +
        original.slice(firstIndex + params.oldText.length);
      if (updated === original) {
        throw new Error(`No changes made to ${params.path}: newText is identical to oldText.`);
      }

      await writeFile(target, updated, "utf8");
      const displayPath = relative(resolve(cwd), target) || params.path;
      const { diff, firstChangedLine } = createUnifiedDiff(
        displayPath,
        original,
        updated,
      );

      return {
        content: [
          {
            type: "text",
            text: `Successfully replaced text in ${params.path}.`,
          },
        ],
        details: {
          diff,
          firstChangedLine,
        },
      };
    },
  });
}

export function createWriteTool(cwd: string): RookToolDefinition {
  return defineTool({
    name: "write",
    label: "Write file",
    description:
      "Write content to a file, creating parent directories if needed and overwriting existing content.",
    promptSnippet: "Create or overwrite a file with the given content.",
    parameters: Type.Object({
      path: Type.String({ description: "Path to the file to write." }),
      content: Type.String({ description: "Full content to write." }),
    }),
    execute: async (_id, params) => {
      const target = resolveToolPath(cwd, params.path);
      let previous: string | undefined;
      try {
        previous = await readFile(target, "utf8");
      } catch {
        previous = undefined;
      }
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, params.content, "utf8");

      const displayPath = relative(resolve(cwd), target) || params.path;
      const diffInfo =
        previous !== undefined
          ? createUnifiedDiff(displayPath, previous, params.content)
          : undefined;
      const bytes = Buffer.byteLength(params.content, "utf8");

      return {
        content: [
          {
            type: "text",
            text: `Successfully wrote ${bytes} bytes to ${params.path}.`,
          },
        ],
        details: {
          bytesWritten: bytes,
          ...(diffInfo ? { diff: diffInfo.diff, firstChangedLine: diffInfo.firstChangedLine } : {}),
        },
      };
    },
  });
}

export function createFindTool(cwd: string): RookToolDefinition {
  return defineTool({
    name: "find",
    label: "Find files",
    description:
      "Search for files by glob pattern under the workspace or a subdirectory. Hidden files and common build/dependency directories are skipped.",
    promptSnippet: "Find files matching a glob pattern.",
    parameters: Type.Object({
      pattern: Type.String({
        description: "Glob pattern to match file paths (e.g. '*.ts', '**/*.test.ts').",
      }),
      path: Type.Optional(
        Type.String({ description: "Directory to search in (default: workspace root)." }),
      ),
      limit: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: 1000,
          description: "Maximum number of results.",
        }),
      ),
    }),
    execute: async (_id, params, signal) => {
      const baseDir = resolveToolPath(cwd, params.path);
      const limit = params.limit ?? MAX_FIND_RESULTS;
      const matcher = globToRegExp(params.pattern);
      const matchBasenameOnly = !params.pattern.includes("/");
      const results: string[] = [];
      let truncated = false;

      const walk = async (dir: string, depth: number): Promise<void> => {
        if (signal?.aborted || depth > MAX_FIND_DEPTH || results.length >= limit) {
          return;
        }
        let entries;
        try {
          entries = await readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
          if (signal?.aborted) return;
          if (entry.name.startsWith(".") || SKIPPED_DIRS.has(entry.name)) continue;
          if (entry.isSymbolicLink()) continue;
          const full = join(dir, entry.name);
          const rel = relative(baseDir, full).replaceAll("\\", "/");
          if (entry.isDirectory()) {
            await walk(full, depth + 1);
            continue;
          }
          const candidate = matchBasenameOnly ? entry.name : rel;
          if (matcher.test(candidate) || matcher.test(rel)) {
            if (results.length >= limit) {
              truncated = true;
              return;
            }
            results.push(rel);
          }
        }
      };

      await walk(baseDir, 0);
      const text = results.length
        ? `${results.join("\n")}${truncated ? `\n\n[Truncated at ${limit} results.]` : ""}`
        : "No files found matching pattern.";
      return {
        content: [{ type: "text", text }],
        details: { count: results.length, truncated },
      };
    },
  });
}

export function createLsTool(cwd: string): RookToolDefinition {
  return defineTool({
    name: "ls",
    label: "List directory",
    description:
      "List entries in a directory sorted alphabetically. Directories have a trailing '/'.",
    promptSnippet: "List files and directories at a path.",
    parameters: Type.Object({
      path: Type.Optional(
        Type.String({ description: "Directory to list (default: workspace root)." }),
      ),
      limit: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: 1000,
          description: "Maximum number of entries to return.",
        }),
      ),
    }),
    execute: async (_id, params) => {
      const target = resolveToolPath(cwd, params.path);
      const info = await stat(target);
      if (!info.isDirectory()) {
        throw new Error(`Not a directory: ${params.path ?? "."}`);
      }
      const limit = params.limit ?? MAX_LS_ENTRIES;
      const entries = await readdir(target, { withFileTypes: true });
      const formatted = entries
        .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
        .sort((a, b) => a.localeCompare(b));
      const truncated = formatted.length > limit;
      const shown = formatted.slice(0, limit);
      const text = shown.length
        ? `${shown.join("\n")}${truncated ? `\n\n[Truncated at ${limit} entries of ${formatted.length}.]` : ""}`
        : "(empty directory)";
      return {
        content: [{ type: "text", text }],
        details: { count: shown.length, total: formatted.length, truncated },
      };
    },
  });
}

export function createBuiltinFsTools(cwd: string): RookToolDefinition[] {
  return [
    createReadTool(cwd),
    createEditTool(cwd),
    createWriteTool(cwd),
    createFindTool(cwd),
    createLsTool(cwd),
  ];
}
