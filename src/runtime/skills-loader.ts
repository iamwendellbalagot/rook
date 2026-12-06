import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";

export interface LoadedSkill {
  name: string;
  description: string;
  filePath: string;
  baseDir: string;
  source: string;
}

export interface SkillDiagnostic {
  type: "warning" | "error";
  message: string;
  path: string;
}

export interface LoadSkillsResult {
  skills: LoadedSkill[];
  diagnostics: SkillDiagnostic[];
}

export interface LoadSkillsOptions {
  dir: string;
  source: string;
}

const MAX_SKILL_BYTES = 128 * 1024;
const MAX_SKILL_EXPAND_BYTES = 64 * 1024;
const MAX_SCAN_DEPTH = 4;

/**
 * Native Rook SKILL.md discovery and frontmatter parser.
 * Replaces `loadSkillsFromDir` from `@earendil-works/pi-coding-agent`.
 */
export function loadSkillsFromDir(
  options: LoadSkillsOptions,
): LoadSkillsResult {
  const skills: LoadedSkill[] = [];
  const diagnostics: SkillDiagnostic[] = [];
  const root = resolve(options.dir);

  let realRoot: string;
  try {
    const stat = lstatSync(root);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return { skills, diagnostics };
    }
    realRoot = realpathSync(root);
  } catch {
    return { skills, diagnostics };
  }

  scanDirectory(root, realRoot, options.source, 0, skills, diagnostics);
  skills.sort((a, b) => a.name.localeCompare(b.name));
  return { skills, diagnostics };
}

function scanDirectory(
  dir: string,
  realRoot: string,
  source: string,
  depth: number,
  skills: LoadedSkill[],
  diagnostics: SkillDiagnostic[],
): void {
  if (depth > MAX_SCAN_DEPTH) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const fullPath = join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;

    if (entry.isDirectory()) {
      scanDirectory(fullPath, realRoot, source, depth + 1, skills, diagnostics);
      continue;
    }

    if (entry.isFile() && entry.name === "SKILL.md") {
      try {
        const realFile = realpathSync(fullPath);
        if (!isInside(realFile, realRoot)) continue;
        const stat = lstatSync(fullPath);
        if (stat.size > MAX_SKILL_BYTES) {
          diagnostics.push({
            type: "warning",
            message: `Skipped oversized SKILL.md (${stat.size} bytes).`,
            path: fullPath,
          });
          continue;
        }
        const raw = readFileSync(fullPath, "utf8");
        const meta = parseFrontmatter(raw);
        const baseDir = dirname(fullPath);
        const name = meta.name || basename(baseDir);
        const description = meta.description || "";
        if (!name) {
          diagnostics.push({
            type: "warning",
            message: "Skill is missing a name.",
            path: fullPath,
          });
          continue;
        }
        skills.push({
          name,
          description,
          filePath: fullPath,
          baseDir,
          source,
        });
      } catch (error) {
        diagnostics.push({
          type: "error",
          message:
            error instanceof Error ? error.message : "Failed to read SKILL.md.",
          path: fullPath,
        });
      }
    }
  }
}

function isInside(target: string, root: string): boolean {
  const rel = relative(root, target);
  return (
    rel === "" ||
    (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel))
  );
}

function parseFrontmatter(content: string): {
  name?: string;
  description?: string;
} {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match?.[1]) return {};
  const lines = match[1].split(/\r?\n/);
  const result: { name?: string; description?: string } = {};

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const keyMatch = line.match(/^(name|description)\s*:\s*(.*)$/);
    if (!keyMatch) continue;
    const key = keyMatch[1] as "name" | "description";
    let value = (keyMatch[2] ?? "").trim();

    if (value === "|" || value === ">" || value === "|-" || value === ">-") {
      const folded: string[] = [];
      while (i + 1 < lines.length) {
        const next = lines[i + 1] ?? "";
        if (!/^\s+/.test(next) && next.trim() !== "") break;
        i++;
        folded.push(next.trim());
      }
      value = folded.join(" ").trim();
    } else if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1).trim();
    }

    if (value) result[key] = value;
  }

  return result;
}

/**
 * Expands `/<skill-name>` or `/skill:<skill-name>` commands into the skill's
 * SKILL.md instructions plus any trailing user arguments.
 */
export function expandSkillCommand(
  prompt: string,
  skills: readonly LoadedSkill[],
): { expanded: string; skillName?: string } {
  const trimmed = prompt.trim();
  if (!trimmed.startsWith("/")) return { expanded: prompt };

  const match = /^\/(?:skill:)?([^\s]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match?.[1]) return { expanded: prompt };
  const requestedName = match[1];
  const trailingArgs = (match[2] ?? "").trim();

  const skill = skills.find((s) => s.name === requestedName);
  if (!skill) return { expanded: prompt };

  try {
    const stat = lstatSync(skill.filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { expanded: prompt };
    }
    const realFile = realpathSync(skill.filePath);
    const realBase = realpathSync(skill.baseDir);
    if (!isInside(realFile, realBase)) {
      return { expanded: prompt };
    }

    let content = readFileSync(realFile, "utf8");
    const stripped = content
      .replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "")
      .trim();
    content = stripped || content.trim();
    if (Buffer.byteLength(content, "utf8") > MAX_SKILL_EXPAND_BYTES) {
      content = `${content.slice(0, MAX_SKILL_EXPAND_BYTES)}\n\n[Skill instructions truncated at 64 KiB.]`;
    }

    const parts = [
      `<skill name="${skill.name}" location="${skill.filePath}">`,
      content,
      "</skill>",
    ];
    if (trailingArgs) {
      parts.push("", trailingArgs);
    }
    return { expanded: parts.join("\n"), skillName: skill.name };
  } catch {
    return { expanded: prompt };
  }
}
