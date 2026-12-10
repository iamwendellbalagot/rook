import { execFile as execFileCallback } from "node:child_process";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import {
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { promisify } from "node:util";
import { Type } from "typebox";
import { MAX_IMAGE_BYTES } from "../image-limits.js";
import { defineTool, type RookToolDefinition } from "../types.js";
import { FileReadTracker } from "./file-state.js";
import { checkFileSyntax } from "./syntax-check.js";

const execFile = promisify(execFileCallback);

const DEFAULT_READ_LINES = 2000;
const MAX_READ_BYTES = 50 * 1024;
const MAX_READ_LINE_CHARS = 2000;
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

export interface BuiltinFsToolsOptions {
  fileTracker?: FileReadTracker;
}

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

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function findExactMatchOffsets(haystack: string, needle: string): number[] {
  const offsets: number[] = [];
  let from = 0;
  while (from <= haystack.length) {
    const idx = haystack.indexOf(needle, from);
    if (idx === -1) break;
    offsets.push(idx);
    from = idx + Math.max(1, needle.length);
  }
  return offsets;
}

function findLineSpanMatches(
  fileLines: readonly string[],
  needleLines: readonly string[],
  normalizer: (line: string) => string,
): number[] {
  if (needleLines.length === 0 || needleLines.length > fileLines.length) {
    return [];
  }
  const normalizedNeedle = needleLines.map(normalizer);
  const hasNonEmpty = normalizedNeedle.some((l) => l.length > 0);
  if (!hasNonEmpty) return [];

  const matches: number[] = [];
  const limit = fileLines.length - needleLines.length;
  for (let start = 0; start <= limit; start++) {
    let ok = true;
    for (let j = 0; j < needleLines.length; j++) {
      if (normalizer(fileLines[start + j]!) !== normalizedNeedle[j]) {
        ok = false;
        break;
      }
    }
    if (ok) matches.push(start);
  }
  return matches;
}

function leadingWhitespace(line: string): string {
  const match = line.match(/^[ \t]*/);
  return match ? match[0] : "";
}

function reindentReplacement(
  replacement: string,
  oldSpanLines: readonly string[],
  needleLines: readonly string[],
): string {
  const oldFirstNonEmpty = needleLines.find((l) => l.trim().length > 0);
  const targetFirstNonEmpty = oldSpanLines.find((l) => l.trim().length > 0);
  if (!oldFirstNonEmpty || !targetFirstNonEmpty) return replacement;

  const oldIndent = leadingWhitespace(oldFirstNonEmpty);
  const targetIndent = leadingWhitespace(targetFirstNonEmpty);
  if (oldIndent === targetIndent) return replacement;

  return replacement
    .split("\n")
    .map((line) => {
      if (!line.trim()) return "";
      if (oldIndent && line.startsWith(oldIndent)) {
        return targetIndent + line.slice(oldIndent.length);
      }
      if (!oldIndent) {
        return targetIndent + line;
      }
      return line;
    })
    .join("\n");
}

function nearestMatchHint(fileContent: string, needle: string): string {
  const fileLines = fileContent.split("\n");
  const needleTokens = new Set(
    needle
      .toLowerCase()
      .split(/[^a-z0-9_]+/)
      .filter((t) => t.length >= 2),
  );
  if (needleTokens.size === 0 || fileLines.length === 0) return "";

  let bestLine = -1;
  let bestScore = 0;
  for (let i = 0; i < fileLines.length; i++) {
    const lineTokens = fileLines[i]!.toLowerCase().split(/[^a-z0-9_]+/);
    let score = 0;
    for (const tok of lineTokens) {
      if (needleTokens.has(tok)) score++;
    }
    if (score > bestScore) {
      bestScore = score;
      bestLine = i;
    }
  }
  if (bestLine === -1 || bestScore === 0) return "";

  const start = Math.max(0, bestLine - 2);
  const end = Math.min(fileLines.length, bestLine + 4);
  const snippet = fileLines
    .slice(start, end)
    .map((line, idx) => `${start + idx + 1}: ${line.slice(0, 200)}`)
    .join("\n");
  return ` Nearest match around line ${bestLine + 1}:\n${snippet}`;
}

function applyHunk(
  content: string,
  oldText: string,
  newText: string,
  displayPath: string,
  replaceAll = false,
): string {
  if (!oldText) {
    throw new Error(
      `Invalid edit for ${displayPath}: oldText must not be empty.`,
    );
  }
  if (oldText === newText) {
    throw new Error(
      `No changes made to ${displayPath}: newText is identical to oldText.`,
    );
  }

  // 1. Exact match
  const exactOffsets = findExactMatchOffsets(content, oldText);
  if (replaceAll && exactOffsets.length > 0) {
    return content.split(oldText).join(newText);
  }
  if (exactOffsets.length === 1) {
    const idx = exactOffsets[0]!;
    return (
      content.slice(0, idx) + newText + content.slice(idx + oldText.length)
    );
  }
  if (exactOffsets.length > 1) {
    const lines = exactOffsets.map((offset) => lineNumberAt(content, offset));
    throw new Error(
      `Found ${exactOffsets.length} matches of oldText in ${displayPath} at lines ${lines.join(", ")}. Include more surrounding context to make the match unique.`,
    );
  }

  // 2. Trailing-whitespace-normalized line match (unique only)
  const fileLines = content.split("\n");
  const needleLines = oldText.split("\n");
  const rstripMatches = findLineSpanMatches(fileLines, needleLines, (l) =>
    l.trimEnd(),
  );
  if (rstripMatches.length === 1) {
    const start = rstripMatches[0]!;
    const updatedLines = [
      ...fileLines.slice(0, start),
      ...newText.split("\n"),
      ...fileLines.slice(start + needleLines.length),
    ];
    return updatedLines.join("\n");
  }
  if (rstripMatches.length > 1) {
    const lines = rstripMatches.map((idx) => idx + 1);
    throw new Error(
      `Found ${rstripMatches.length} matches of oldText in ${displayPath} at lines ${lines.join(", ")}. Include more surrounding context to make the match unique.`,
    );
  }

  // 3. Indentation-normalized line match (unique only)
  const trimMatches = findLineSpanMatches(fileLines, needleLines, (l) =>
    l.trim(),
  );
  if (trimMatches.length === 1) {
    const start = trimMatches[0]!;
    const targetSpan = fileLines.slice(start, start + needleLines.length);
    const reindented = reindentReplacement(newText, targetSpan, needleLines);
    const updatedLines = [
      ...fileLines.slice(0, start),
      ...reindented.split("\n"),
      ...fileLines.slice(start + needleLines.length),
    ];
    return updatedLines.join("\n");
  }
  if (trimMatches.length > 1) {
    const lines = trimMatches.map((idx) => idx + 1);
    throw new Error(
      `Found ${trimMatches.length} matches of oldText in ${displayPath} at lines ${lines.join(", ")}. Include more surrounding context to make the match unique.`,
    );
  }

  const hint = nearestMatchHint(content, oldText);
  throw new Error(
    `Could not find oldText in ${displayPath}. Verify whitespace and context.${hint}`,
  );
}

export function createReadTool(
  cwd: string,
  options: BuiltinFsToolsOptions = {},
): RookToolDefinition {
  return defineTool({
    name: "read",
    label: "Read file",
    description:
      "Read the contents of a file with 1-based line numbers (`N: `). Supports text files (with optional 1-based offset and limit) and common image formats.",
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
      const [buf, fileStat] = await Promise.all([
        readFile(target),
        stat(target),
      ]);
      const ext = extname(target).toLowerCase();
      const mimeType = IMAGE_MIME[ext];
      if (mimeType) {
        if (buf.length > MAX_IMAGE_BYTES) {
          return {
            content: [
              {
                type: "text",
                text: `Image ${params.path} is ${buf.length} bytes; the limit is ${MAX_IMAGE_BYTES} bytes. Resize or crop it and try again.`,
              },
            ],
            isError: true,
          };
        }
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

      const rawText = buf.toString("utf8");
      options.fileTracker?.record(target, rawText, fileStat.mtimeMs);

      const allLines = rawText.split("\n");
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

      const windowKey = `${target}\0${startLine}\0${maxLines}`;
      if (options.fileTracker?.observeWindow(windowKey, rawText)) {
        return {
          content: [
            {
              type: "text",
              text: `Unchanged since the earlier read of ${params.path} lines ${startLine}-${Math.min(allLines.length, startLine + maxLines - 1)} in this session; that output is already in the conversation above.`,
            },
          ],
          details: {
            path: params.path,
            startLine,
            endLine: Math.min(allLines.length, startLine + maxLines - 1),
            totalLines: allLines.length,
            truncated: false,
            unchanged: true,
          },
        };
      }

      const selected: string[] = [];
      let bytes = 0;
      let truncated = false;
      const startIndex = startLine - 1;
      const endLimit = Math.min(allLines.length, startIndex + maxLines);

      for (let i = startIndex; i < endLimit; i++) {
        const rawLine = allLines[i] ?? "";
        const capped =
          rawLine.length > MAX_READ_LINE_CHARS
            ? `${rawLine.slice(0, MAX_READ_LINE_CHARS)}… [line truncated, ${rawLine.length} chars total]`
            : rawLine;
        const formatted = `${i + 1}: ${capped}`;
        const lineBytes = Buffer.byteLength(formatted, "utf8") + 1;
        if (bytes + lineBytes > MAX_READ_BYTES && selected.length > 0) {
          truncated = true;
          break;
        }
        selected.push(formatted);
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
          unchanged: false,
        },
      };
    },
  });
}

export function createEditTool(
  cwd: string,
  options: BuiltinFsToolsOptions = {},
): RookToolDefinition {
  return defineTool({
    name: "edit",
    label: "Edit file",
    description:
      "Replace one or more exact substrings in a file atomically. Supply either (oldText, newText) for a single edit or edits=[{oldText, newText}, ...] for multi-hunk edits in one call.",
    promptSnippet:
      "Make targeted single- or multi-hunk edits to an existing file.",
    parameters: Type.Object({
      path: Type.String({ description: "Path to the file to edit." }),
      oldText: Type.Optional(
        Type.String({
          description:
            "Exact text to find and replace (for single-hunk edits).",
        }),
      ),
      newText: Type.Optional(
        Type.String({
          description: "Replacement text (for single-hunk edits).",
        }),
      ),
      edits: Type.Optional(
        Type.Array(
          Type.Object({
            oldText: Type.String({
              description: "Exact text to find and replace.",
            }),
            newText: Type.String({ description: "Replacement text." }),
          }),
          {
            minItems: 1,
            description: "Ordered list of atomic hunks to apply to this file.",
          },
        ),
      ),
      replaceAll: Type.Optional(
        Type.Boolean({
          description:
            "Replace every exact occurrence of each oldText (for renames) instead of requiring a unique match.",
        }),
      ),
    }),
    execute: async (_id, params) => {
      const hunks =
        params.edits && params.edits.length > 0
          ? params.edits
          : params.oldText !== undefined && params.newText !== undefined
            ? [{ oldText: params.oldText, newText: params.newText }]
            : undefined;
      if (!hunks || hunks.length === 0) {
        throw new Error(
          "Provide either (oldText, newText) or a non-empty edits array.",
        );
      }

      const target = resolveToolPath(cwd, params.path);
      const original = await readFile(target, "utf8");
      options.fileTracker?.assertNotStale(target, original, params.path);

      let working = original;
      for (const hunk of hunks) {
        working = applyHunk(
          working,
          hunk.oldText,
          hunk.newText,
          params.path,
          params.replaceAll === true,
        );
      }

      if (working === original) {
        throw new Error(`No changes made to ${params.path}.`);
      }

      await writeFile(target, working, "utf8");
      const updatedStat = await stat(target);
      options.fileTracker?.record(target, working, updatedStat.mtimeMs);

      const displayPath = relative(resolve(cwd), target) || params.path;
      const { diff, firstChangedLine } = createUnifiedDiff(
        displayPath,
        original,
        working,
      );
      const syntaxErrors = await checkFileSyntax(target, working);
      const syntaxNote = syntaxErrors.length
        ? `\n\n[Syntax warning in ${params.path}:\n${syntaxErrors.map((e) => `- ${e}`).join("\n")}]`
        : "";

      return {
        content: [
          {
            type: "text",
            text: `Successfully applied ${hunks.length} ${hunks.length === 1 ? "edit" : "edits"} to ${params.path}.${syntaxNote}`,
          },
        ],
        details: {
          diff,
          firstChangedLine,
          hunksApplied: hunks.length,
          ...(syntaxErrors.length ? { syntaxWarnings: syntaxErrors } : {}),
        },
      };
    },
  });
}

export function createWriteTool(
  cwd: string,
  options: BuiltinFsToolsOptions = {},
): RookToolDefinition {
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
      if (previous !== undefined) {
        options.fileTracker?.assertNotStale(target, previous, params.path);
      }

      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, params.content, "utf8");
      const updatedStat = await stat(target);
      options.fileTracker?.record(target, params.content, updatedStat.mtimeMs);

      const displayPath = relative(resolve(cwd), target) || params.path;
      const diffInfo =
        previous !== undefined
          ? createUnifiedDiff(displayPath, previous, params.content)
          : undefined;
      const bytes = Buffer.byteLength(params.content, "utf8");
      const syntaxErrors = await checkFileSyntax(target, params.content);
      const syntaxNote = syntaxErrors.length
        ? `\n\n[Syntax warning in ${params.path}:\n${syntaxErrors.map((e) => `- ${e}`).join("\n")}]`
        : "";

      return {
        content: [
          {
            type: "text",
            text: `Successfully wrote ${bytes} bytes to ${params.path}.${syntaxNote}`,
          },
        ],
        details: {
          bytesWritten: bytes,
          firstChangedLine: diffInfo?.firstChangedLine ?? 1,
          ...(diffInfo ? { diff: diffInfo.diff } : {}),
          ...(syntaxErrors.length ? { syntaxWarnings: syntaxErrors } : {}),
        },
      };
    },
  });
}

async function listGitFiles(
  baseDir: string,
  signal?: AbortSignal,
): Promise<string[] | undefined> {
  try {
    const { stdout } = await execFile(
      "git",
      ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      {
        cwd: baseDir,
        timeout: 5000,
        maxBuffer: 4 * 1024 * 1024,
        ...(signal ? { signal } : {}),
      },
    );
    return stdout
      .split("\0")
      .filter(
        (entry) =>
          entry.length > 0 && !entry.startsWith(".") && !entry.includes("/."),
      );
  } catch {
    return undefined;
  }
}

export function createFindTool(cwd: string): RookToolDefinition {
  return defineTool({
    name: "find",
    label: "Find files",
    description:
      "Search for files by glob pattern under the workspace or a subdirectory. Honors .gitignore inside Git repositories and skips hidden/dependency directories.",
    promptSnippet: "Find files matching a glob pattern.",
    parameters: Type.Object({
      pattern: Type.String({
        description:
          "Glob pattern to match file paths (e.g. '*.ts', '**/*.test.ts').",
      }),
      path: Type.Optional(
        Type.String({
          description: "Directory to search in (default: workspace root).",
        }),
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

      const gitFiles = await listGitFiles(baseDir, signal);
      if (gitFiles) {
        gitFiles.sort((a, b) => a.localeCompare(b));
        for (const rel of gitFiles) {
          if (signal?.aborted) break;
          const base = rel.split("/").pop() ?? rel;
          const candidate = matchBasenameOnly ? base : rel;
          if (matcher.test(candidate) || matcher.test(rel)) {
            if (results.length >= limit) {
              truncated = true;
              break;
            }
            results.push(rel);
          }
        }
      } else {
        const walk = async (dir: string, depth: number): Promise<void> => {
          if (
            signal?.aborted ||
            depth > MAX_FIND_DEPTH ||
            results.length >= limit
          ) {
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
            if (entry.name.startsWith(".") || SKIPPED_DIRS.has(entry.name)) {
              continue;
            }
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
      }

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
        Type.String({
          description: "Directory to list (default: workspace root).",
        }),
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

export function createBuiltinFsTools(
  cwd: string,
  options: BuiltinFsToolsOptions = {},
): RookToolDefinition[] {
  return [
    createReadTool(cwd, options),
    createEditTool(cwd, options),
    createWriteTool(cwd, options),
    createFindTool(cwd),
    createLsTool(cwd),
  ];
}
