import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";

export interface ProjectRecipeHint {
  name: string;
  program: string;
  args: string[];
  cwd?: string;
  command: string;
}

const MAX_RECIPE_BYTES = 32 * 1024;
const MAX_RECIPES = 24;

/** Load `.laplace/recipes.toml` safely as read-only verification command hints. */
export async function loadProjectRecipes(
  cwd: string,
): Promise<ProjectRecipeHint[]> {
  const dirPath = join(cwd, ".laplace");
  const filePath = join(dirPath, "recipes.toml");
  try {
    const dirStat = await lstat(dirPath);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return [];
    const fileStat = await lstat(filePath);
    if (
      fileStat.isSymbolicLink() ||
      !fileStat.isFile() ||
      fileStat.size > MAX_RECIPE_BYTES
    ) {
      return [];
    }
    const content = await readFile(filePath, "utf8");
    if (Buffer.byteLength(content, "utf8") > MAX_RECIPE_BYTES) return [];
    return parseLaplaceRecipesToml(content);
  } catch {
    return [];
  }
}

export function parseLaplaceRecipesToml(source: string): ProjectRecipeHint[] {
  const sections = new Map<string, Record<string, unknown>>();
  let current: string | undefined;
  const lines = source.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const raw = stripTomlComment(lines[i] ?? "").trim();
    if (!raw) continue;
    const headerMatch = /^\[recipes\.([A-Za-z0-9_-]{1,64})\]$/.exec(raw);
    if (headerMatch && headerMatch[1]) {
      const name = headerMatch[1];
      current = name;
      if (!sections.has(name)) sections.set(name, {});
      continue;
    }
    if (raw.startsWith("[")) {
      current = undefined;
      continue;
    }
    if (!current) continue;
    const eqIndex = raw.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = raw.slice(0, eqIndex).trim();
    let valueText = raw.slice(eqIndex + 1).trim();

    if (valueText.startsWith("[") && !hasBalancedBrackets(valueText)) {
      while (i + 1 < lines.length && !hasBalancedBrackets(valueText)) {
        i++;
        valueText += ` ${stripTomlComment(lines[i] ?? "").trim()}`;
      }
    }

    const parsedValue = parseTomlValue(valueText);
    if (parsedValue !== undefined) {
      sections.get(current)![key] = parsedValue;
    }
  }

  const recipes: ProjectRecipeHint[] = [];
  for (const [name, fields] of sections) {
    if (recipes.length >= MAX_RECIPES) break;
    const program =
      typeof fields.program === "string" ? fields.program.trim() : "";
    if (!program) continue;
    const args = Array.isArray(fields.args)
      ? fields.args.filter((item): item is string => typeof item === "string")
      : [];
    const cwdValue =
      typeof fields.cwd === "string" && fields.cwd.trim()
        ? fields.cwd.trim()
        : undefined;
    recipes.push({
      name,
      program,
      args,
      ...(cwdValue ? { cwd: cwdValue } : {}),
      command: [program, ...args].map(quoteShellToken).join(" "),
    });
  }
  return recipes;
}

function stripTomlComment(line: string): string {
  let quote: '"' | "'" | undefined;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote === '"') {
      escaped = true;
      continue;
    }
    if (ch === quote) {
      quote = undefined;
      continue;
    }
    if (!quote && (ch === '"' || ch === "'")) {
      quote = ch;
      continue;
    }
    if (!quote && ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function hasBalancedBrackets(text: string): boolean {
  let depth = 0;
  let quote: '"' | "'" | undefined;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote === '"') {
      escaped = true;
      continue;
    }
    if (ch === quote) {
      quote = undefined;
      continue;
    }
    if (!quote && (ch === '"' || ch === "'")) {
      quote = ch;
      continue;
    }
    if (!quote && ch === "[") depth++;
    if (!quote && ch === "]") depth--;
  }
  return depth <= 0;
}

function parseTomlValue(raw: string): unknown {
  if (
    (raw.startsWith('"') && raw.endsWith('"')) ||
    (raw.startsWith("'") && raw.endsWith("'"))
  ) {
    return parseTomlString(raw);
  }
  if (raw.startsWith("[") && raw.endsWith("]")) {
    return parseTomlStringArray(raw.slice(1, -1));
  }
  if (/^\d+$/.test(raw)) return Number(raw);
  return undefined;
}

function parseTomlString(raw: string): string {
  if (raw.startsWith("'")) return raw.slice(1, -1);
  try {
    return JSON.parse(raw) as string;
  } catch {
    return raw.slice(1, -1);
  }
}

function parseTomlStringArray(inner: string): string[] {
  const items: string[] = [];
  let i = 0;
  while (i < inner.length) {
    while (i < inner.length && /[\s,]/.test(inner[i]!)) i++;
    if (i >= inner.length) break;
    const quote = inner[i];
    if (quote !== '"' && quote !== "'") break;
    let j = i + 1;
    let escaped = false;
    while (j < inner.length) {
      const ch = inner[j];
      if (escaped) {
        escaped = false;
      } else if (ch === "\\" && quote === '"') {
        escaped = true;
      } else if (ch === quote) {
        break;
      }
      j++;
    }
    if (j >= inner.length) break;
    items.push(parseTomlString(inner.slice(i, j + 1)));
    i = j + 1;
  }
  return items;
}

function quoteShellToken(token: string): string {
  if (/^[A-Za-z0-9_./:=@-]+$/.test(token)) return token;
  return `'${token.replaceAll("'", "'\\''")}'`;
}
