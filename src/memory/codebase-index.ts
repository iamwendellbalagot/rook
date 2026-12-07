import { execFile } from "node:child_process";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type {
  IndexedRepoFile,
  RepoCoChangeEdge,
  RookStore,
} from "../db/store.js";
import type { GitSnapshot, RepositoryIdentity } from "../repo/workspace.js";

const execFileAsync = promisify(execFile);

export const MAX_INDEXED_FILES = 4000;
const INDEX_IO_CONCURRENCY = 32;

/** Runs `fn` over `items` with bounded concurrency; results keep input order. */
async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workers = Math.min(limit, items.length);
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (nextIndex < items.length) {
        const index = nextIndex++;
        results[index] = await fn(items[index]!);
      }
    }),
  );
  return results;
}
const MAX_FILE_BYTES = 128 * 1024;
const MAX_CO_CHANGE_COMMITS = 150;
const MAX_CO_CHANGE_FILES_PER_COMMIT = 20;
const MAX_CO_CHANGE_EDGES = 120;

export const SOURCE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".swift",
  ".cs",
  ".rb",
  ".php",
  ".vue",
  ".svelte",
]);

const EXCLUDED_SEGMENTS = new Set([
  ".git",
  ".ssh",
  ".aws",
  ".azure",
  ".gnupg",
  ".config",
  ".pi",
  "node_modules",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  ".venv",
  "venv",
  "target",
  "dist",
  "build",
  "coverage",
  "__pycache__",
]);

export interface FileRelationships {
  path: string;
  symbols: string[];
  importers: string[];
  imports: string[];
  coChanges: Array<{ path: string; count: number }>;
  siblingTest?: string;
}

export interface SubsystemSummary {
  name: string;
  fileCount: number;
  hubs: Array<{ path: string; importedBy: number; symbols: string[] }>;
}

export interface CodebaseMapResultItem {
  path: string;
  symbols: string[];
  importedBy: number;
  score: number;
}

export class CodebaseIndex {
  private readonly filesByPath = new Map<string, IndexedRepoFile>();
  private readonly importersByPath = new Map<string, string[]>();
  private readonly coChangesByPath = new Map<
    string,
    Array<{ path: string; count: number }>
  >();

  constructor(
    files: readonly IndexedRepoFile[] = [],
    coChanges: readonly RepoCoChangeEdge[] = [],
  ) {
    this.load(files, coChanges);
  }

  get size(): number {
    return this.filesByPath.size;
  }

  load(
    files: readonly IndexedRepoFile[],
    coChanges: readonly RepoCoChangeEdge[],
  ): void {
    this.filesByPath.clear();
    this.importersByPath.clear();
    this.coChangesByPath.clear();

    const knownPaths = new Set<string>();
    for (const file of files) {
      const normalized = normalizeRepoRelative(file.path);
      this.filesByPath.set(normalized, { ...file, path: normalized });
      knownPaths.add(normalized);
    }

    const importersSet = new Map<string, Set<string>>();
    for (const file of this.filesByPath.values()) {
      for (const imported of file.imports) {
        if (!knownPaths.has(imported) || imported === file.path) continue;
        let set = importersSet.get(imported);
        if (!set) {
          set = new Set();
          importersSet.set(imported, set);
        }
        set.add(file.path);
      }
    }
    for (const [target, callers] of importersSet) {
      this.importersByPath.set(
        target,
        [...callers].sort((a, b) => a.localeCompare(b)),
      );
    }

    for (const edge of coChanges) {
      const a = normalizeRepoRelative(edge.pathA);
      const b = normalizeRepoRelative(edge.pathB);
      if (!knownPaths.has(a) || !knownPaths.has(b) || a === b) continue;
      const listA = this.coChangesByPath.get(a) ?? [];
      listA.push({ path: b, count: edge.coChangeCount });
      this.coChangesByPath.set(a, listA);
      const listB = this.coChangesByPath.get(b) ?? [];
      listB.push({ path: a, count: edge.coChangeCount });
      this.coChangesByPath.set(b, listB);
    }
    for (const list of this.coChangesByPath.values()) {
      list.sort((a, b) => b.count - a.count || a.path.localeCompare(b.path));
    }
  }

  getFileRelationships(relPath: string): FileRelationships | undefined {
    const normalized = normalizeRepoRelative(relPath);
    const entry = this.filesByPath.get(normalized);
    const importers = this.importersByPath.get(normalized) ?? [];
    const coChanges = this.coChangesByPath.get(normalized) ?? [];
    if (!entry && importers.length === 0 && coChanges.length === 0) {
      return undefined;
    }
    const siblingTest = findSiblingTest(normalized, this.filesByPath);
    return {
      path: normalized,
      symbols: entry?.symbols ?? [],
      importers,
      imports: entry?.imports ?? [],
      coChanges,
      ...(siblingTest ? { siblingTest } : {}),
    };
  }

  queryMap(options: { query?: string; pathPrefix?: string; limit?: number }): {
    items: CodebaseMapResultItem[];
    total: number;
  } {
    const prefix = options.pathPrefix
      ? normalizeRepoRelative(options.pathPrefix).replace(/\/+$/, "")
      : "";
    const queryTerms = (options.query ?? "")
      .toLocaleLowerCase()
      .split(/[^\p{L}\p{N}_$]+/u)
      .filter((term) => term.length > 1)
      .slice(0, 12);

    const results: CodebaseMapResultItem[] = [];
    for (const file of this.filesByPath.values()) {
      if (
        prefix &&
        file.path !== prefix &&
        !file.path.startsWith(`${prefix}/`)
      ) {
        continue;
      }
      const importedBy = this.importersByPath.get(file.path)?.length ?? 0;
      const pathLower = file.path.toLocaleLowerCase();
      const symbolsLower = file.symbols.join(" ").toLocaleLowerCase();
      const score =
        queryTerms.reduce(
          (acc, term) =>
            acc +
            (pathLower.includes(term) ? 5 : 0) +
            (symbolsLower.includes(term) ? 4 : 0),
          0,
        ) + importedBy;
      results.push({
        path: file.path,
        symbols: file.symbols,
        importedBy,
        score,
      });
    }
    results.sort(
      (a, b) =>
        b.score - a.score ||
        b.importedBy - a.importedBy ||
        a.path.localeCompare(b.path),
    );
    const limit = Math.max(1, Math.min(40, options.limit ?? 30));
    return { items: results.slice(0, limit), total: results.length };
  }

  summarizeSubsystems(maxSubsystems = 6): SubsystemSummary[] {
    const groups = new Map<string, IndexedRepoFile[]>();
    for (const file of this.filesByPath.values()) {
      const parts = file.path.split("/");
      const key =
        parts.length <= 1
          ? "(root)"
          : parts.length === 2
            ? parts[0]!
            : `${parts[0]}/${parts[1]}`;
      const list = groups.get(key) ?? [];
      list.push(file);
      groups.set(key, list);
    }

    const summaries: SubsystemSummary[] = [];
    for (const [name, files] of groups) {
      const ranked = [...files].sort((a, b) => {
        const impA = this.importersByPath.get(a.path)?.length ?? 0;
        const impB = this.importersByPath.get(b.path)?.length ?? 0;
        const nonTestA = a.isTest ? 0 : 1;
        const nonTestB = b.isTest ? 0 : 1;
        return (
          impB - impA ||
          nonTestB - nonTestA ||
          b.symbols.length - a.symbols.length ||
          a.path.localeCompare(b.path)
        );
      });
      summaries.push({
        name,
        fileCount: files.length,
        hubs: ranked.slice(0, 2).map((hub) => ({
          path: hub.path,
          importedBy: this.importersByPath.get(hub.path)?.length ?? 0,
          symbols: hub.symbols.slice(0, 4),
        })),
      });
    }
    summaries.sort(
      (a, b) => b.fileCount - a.fileCount || a.name.localeCompare(b.name),
    );
    return summaries.slice(0, maxSubsystems);
  }
}

export async function syncCodebaseIndex(
  store: Pick<
    RookStore,
    | "getIndexedFiles"
    | "upsertIndexedFiles"
    | "deleteIndexedFiles"
    | "getCoChangeHead"
    | "listCoChanges"
    | "replaceCoChanges"
  >,
  repository: RepositoryIdentity,
  snapshot: GitSnapshot | null,
): Promise<CodebaseIndex> {
  const root = await realpath(repository.root).catch(() => repository.root);
  const candidates = await listSafeSourceFiles(root, root);
  const existingRows = store.getIndexedFiles(repository.id);
  const existingByPath = new Map(existingRows.map((row) => [row.path, row]));

  const currentPaths = new Set<string>();
  const changedPaths: Array<{
    path: string;
    mtimeMs: number;
    sizeBytes: number;
  }> = [];

  const scanned = await mapBounded(
    candidates,
    INDEX_IO_CONCURRENCY,
    async (rawPath) => {
      const rel = normalizeRepoRelative(rawPath);
      if (!rel || isSensitiveRelativePath(rel)) return undefined;
      try {
        const info = await lstat(resolve(root, rel));
        if (
          info.isSymbolicLink() ||
          !info.isFile() ||
          info.nlink > 1 ||
          info.size > MAX_FILE_BYTES
        ) {
          return undefined;
        }
        return { rel, mtimeMs: info.mtimeMs, sizeBytes: info.size };
      } catch {
        // Ignore files disappearing mid-scan.
        return undefined;
      }
    },
  );
  for (const entry of scanned) {
    if (!entry) continue;
    currentPaths.add(entry.rel);
    const prev = existingByPath.get(entry.rel);
    if (
      prev &&
      prev.mtimeMs === entry.mtimeMs &&
      prev.sizeBytes === entry.sizeBytes
    ) {
      continue;
    }
    changedPaths.push({
      path: entry.rel,
      mtimeMs: entry.mtimeMs,
      sizeBytes: entry.sizeBytes,
    });
  }

  const deletedPaths = existingRows
    .map((row) => row.path)
    .filter((path) => !currentPaths.has(path));
  if (deletedPaths.length > 0) {
    store.deleteIndexedFiles(repository.id, deletedPaths);
  }

  const allKnownPaths = new Set(currentPaths);
  const now = new Date().toISOString();
  const parsedUpdates: Omit<IndexedRepoFile, "repoId">[] = [];
  const parsed = await mapBounded(
    changedPaths,
    INDEX_IO_CONCURRENCY,
    async (item) => {
      const absolute = resolve(root, item.path);
      try {
        if ((await realpath(absolute)) !== absolute) return undefined;
        const content = await readFile(absolute, "utf8");
        if (content.includes("\0")) return undefined;
        return {
          path: item.path,
          mtimeMs: item.mtimeMs,
          sizeBytes: item.sizeBytes,
          symbols: extractFileSymbols(content, item.path),
          imports: extractFileImports(content, item.path, allKnownPaths),
          isTest: isTestFilePath(item.path),
          updatedAt: now,
        };
      } catch {
        // Skip unreadable file cleanly.
        return undefined;
      }
    },
  );
  for (const update of parsed) {
    if (update) parsedUpdates.push(update);
  }
  if (parsedUpdates.length > 0) {
    store.upsertIndexedFiles(repository.id, parsedUpdates);
  }

  const headCommit = snapshot?.headCommit;
  if (
    repository.kind === "git" &&
    headCommit &&
    store.getCoChangeHead(repository.id) !== headCommit
  ) {
    const edges = await computeGitCoChanges(root, allKnownPaths);
    store.replaceCoChanges(repository.id, headCommit, edges);
  }

  const indexed = store.getIndexedFiles(repository.id);
  const coChanges = store.listCoChanges(repository.id);
  return new CodebaseIndex(indexed, coChanges);
}

export async function listSafeSourceFiles(
  root: string,
  target: string,
): Promise<string[]> {
  try {
    const info = await lstat(target);
    if (target !== root && !info.isDirectory()) {
      return [normalizeRepoRelative(relative(root, target))];
    }
  } catch {
    return [];
  }
  const gitFiles = await gitLsFiles(root, target);
  if (gitFiles) return gitFiles.slice(0, MAX_INDEXED_FILES);

  const found: string[] = [];
  const visit = async (directory: string): Promise<void> => {
    if (found.length >= MAX_INDEXED_FILES) return;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found.length >= MAX_INDEXED_FILES) break;
      const fullPath = resolve(directory, entry.name);
      const rel = normalizeRepoRelative(relative(root, fullPath));
      if (entry.isSymbolicLink() || isSensitiveRelativePath(rel)) continue;
      if (entry.isDirectory()) {
        await visit(fullPath);
      } else if (entry.isFile() && isSourceFilePath(fullPath)) {
        found.push(rel);
      }
    }
  };
  await visit(target);
  return found;
}

async function gitLsFiles(
  root: string,
  target: string,
): Promise<string[] | undefined> {
  const relTarget = normalizeRepoRelative(relative(root, target));
  const prefix = relTarget && relTarget !== "." ? `${relTarget}/` : "";
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      {
        cwd: root,
        encoding: "buffer",
        timeout: 3000,
        maxBuffer: 8 * 1024 * 1024,
      },
    );
    return stdout
      .toString("utf8")
      .split("\0")
      .filter(Boolean)
      .map(normalizeRepoRelative)
      .filter((path) => path.startsWith(prefix))
      .filter((path) => isSourceFilePath(path));
  } catch {
    return undefined;
  }
}

async function computeGitCoChanges(
  root: string,
  knownPaths: ReadonlySet<string>,
): Promise<Array<{ pathA: string; pathB: string; coChangeCount: number }>> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      [
        "log",
        `-n`,
        String(MAX_CO_CHANGE_COMMITS),
        "--name-only",
        "--pretty=format:__COMMIT__",
      ],
      {
        cwd: root,
        encoding: "utf8",
        timeout: 4000,
        maxBuffer: 8 * 1024 * 1024,
      },
    );
    const counts = new Map<string, number>();
    let currentFiles: string[] = [];
    const flushCommit = () => {
      const unique = [...new Set(currentFiles)].filter((p) =>
        knownPaths.has(p),
      );
      if (
        unique.length >= 2 &&
        unique.length <= MAX_CO_CHANGE_FILES_PER_COMMIT
      ) {
        unique.sort();
        for (let i = 0; i < unique.length; i += 1) {
          for (let j = i + 1; j < unique.length; j += 1) {
            const key = `${unique[i]}\0${unique[j]}`;
            counts.set(key, (counts.get(key) ?? 0) + 1);
          }
        }
      }
      currentFiles = [];
    };
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line === "__COMMIT__") {
        flushCommit();
        continue;
      }
      currentFiles.push(normalizeRepoRelative(line));
    }
    flushCommit();

    return [...counts.entries()]
      .filter(([, count]) => count >= 2)
      .map(([key, coChangeCount]) => {
        const [pathA, pathB] = key.split("\0");
        return { pathA: pathA!, pathB: pathB!, coChangeCount };
      })
      .sort(
        (a, b) =>
          b.coChangeCount - a.coChangeCount ||
          a.pathA.localeCompare(b.pathA) ||
          a.pathB.localeCompare(b.pathB),
      )
      .slice(0, MAX_CO_CHANGE_EDGES);
  } catch {
    return [];
  }
}

export function extractFileSymbols(
  content: string,
  filePath: string,
): string[] {
  const extension = fileExtension(filePath);
  const patterns =
    extension === ".py"
      ? [/^\s*(?:async\s+)?(?:def|class)\s+([\w$]+)/gm]
      : extension === ".go"
        ? [/^\s*func(?:\s+\([^)]*\))?\s+([\w$]+)/gm]
        : extension === ".rs"
          ? [
              /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait|type|mod)\s+([\w$]+)/gm,
            ]
          : [
              /^\s*(?:export\s+)?(?:declare\s+)?(?:default\s+)?(?:abstract\s+)?(?:class|function|interface|type|enum|const|let|var)\s+([\w$]+)/gm,
            ];
  const symbols = new Set<string>();
  for (const pattern of patterns) {
    for (const match of content.matchAll(pattern)) {
      if (match[1]) symbols.add(match[1]);
      if (symbols.size >= 24) return [...symbols];
    }
  }
  return [...symbols];
}

export function extractFileImports(
  content: string,
  relPath: string,
  knownPaths: ReadonlySet<string>,
): string[] {
  const ext = fileExtension(relPath);
  const imports = new Set<string>();
  if (ext === ".rs") {
    for (const match of content.matchAll(
      /^\s*(?:pub\s+)?mod\s+([A-Za-z_][\w]*)\s*;/gm,
    )) {
      const modName = match[1];
      if (!modName) continue;
      const base = dirname(relPath);
      for (const candidate of [
        joinPath(base, `${modName}.rs`),
        joinPath(base, `${modName}/mod.rs`),
      ]) {
        if (knownPaths.has(candidate)) imports.add(candidate);
      }
    }
    const cratePrefix = crateRootPrefix(relPath);
    if (cratePrefix) {
      for (const match of content.matchAll(/\bcrate::([A-Za-z_][\w:]*)/g)) {
        const seg = match[1]?.split("::")[0];
        if (!seg) continue;
        for (const candidate of [
          joinPath(cratePrefix, `${seg}.rs`),
          joinPath(cratePrefix, `${seg}/mod.rs`),
        ]) {
          if (knownPaths.has(candidate)) imports.add(candidate);
        }
      }
    }
    return [...imports];
  }

  if (ext === ".py") {
    for (const match of content.matchAll(
      /^\s*from\s+(\.+)([A-Za-z0-9_.]*)\s+import\b/gm,
    )) {
      const dots = match[1] ?? ".";
      const modulePart = (match[2] ?? "").replaceAll(".", "/");
      let base = dirname(relPath);
      for (let i = 1; i < dots.length; i += 1) {
        base = base.includes("/") ? base.slice(0, base.lastIndexOf("/")) : "";
      }
      if (!modulePart) continue;
      for (const candidate of [
        joinPath(base, `${modulePart}.py`),
        joinPath(base, `${modulePart}/__init__.py`),
      ]) {
        if (knownPaths.has(candidate)) imports.add(candidate);
      }
    }
    return [...imports];
  }

  for (const match of content.matchAll(
    /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["'](\.[^"']+)["']/g,
  )) {
    const resolved = resolveRelativeImport(relPath, match[1] ?? "", knownPaths);
    if (resolved) imports.add(resolved);
  }
  return [...imports];
}

function resolveRelativeImport(
  fromPath: string,
  specifier: string,
  knownPaths: ReadonlySet<string>,
): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const fromDir = dirname(fromPath);
  const joined = normalizeRepoRelative(
    join(fromDir === "." ? "" : fromDir, specifier),
  );
  if (!joined || joined.startsWith("..")) return undefined;

  const candidates = [joined];
  if (
    joined.endsWith(".js") ||
    joined.endsWith(".mjs") ||
    joined.endsWith(".cjs")
  ) {
    const stem = joined.replace(/\.[cm]?js$/, "");
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`);
  }
  if (!/\.[^/]+$/.test(joined)) {
    for (const extension of SOURCE_EXTENSIONS) {
      candidates.push(`${joined}${extension}`, `${joined}/index${extension}`);
    }
  }
  return candidates.find((candidate) => knownPaths.has(candidate));
}

function findSiblingTest(
  relPath: string,
  filesByPath: ReadonlyMap<string, IndexedRepoFile>,
): string | undefined {
  if (isTestFilePath(relPath)) return undefined;
  const ext = fileExtension(relPath);
  const stem = relPath.slice(0, relPath.length - ext.length);
  const fileName = basename(stem);
  const candidates = [
    `${stem}.test${ext}`,
    `${stem}.spec${ext}`,
    `${stem}_test${ext}`,
    relPath
      .replace(/^src\//, "tests/")
      .replace(new RegExp(`${escapeRegex(ext)}$`), `.test${ext}`),
    relPath
      .replace(/^src\//, "tests/")
      .replace(new RegExp(`${escapeRegex(ext)}$`), `.spec${ext}`),
    `tests/${fileName}_test${ext}`,
  ];
  for (const candidate of candidates) {
    if (filesByPath.has(candidate)) return candidate;
  }
  return undefined;
}

function crateRootPrefix(relPath: string): string | undefined {
  const idx = relPath.indexOf("/src/");
  if (idx !== -1) return relPath.slice(0, idx + 4);
  if (relPath.startsWith("src/")) return "src";
  return undefined;
}

export function isTestFilePath(path: string): boolean {
  const lower = path.toLowerCase();
  return (
    /(?:^|\/)(?:tests?|__tests__|spec)\//.test(lower) ||
    /\.(?:test|spec)\.[^/]+$/.test(lower) ||
    /_test\.[^/]+$/.test(lower)
  );
}

export function isSourceFilePath(path: string): boolean {
  return SOURCE_EXTENSIONS.has(fileExtension(path));
}

export function isSensitiveRelativePath(path: string): boolean {
  return path
    .split(/[\\/]+/)
    .filter(Boolean)
    .some((segment) => {
      const lower = segment.toLowerCase();
      return (
        EXCLUDED_SEGMENTS.has(lower) ||
        lower.startsWith(".env") ||
        lower === "credentials" ||
        /\.(?:pem|key|p12|pfx)$/i.test(lower) ||
        lower === "id_rsa" ||
        lower === "id_ed25519"
      );
    });
}

export function isWithinRoot(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`));
}

export function normalizeRepoRelative(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.\//, "");
}

function fileExtension(path: string): string {
  const name = basename(path);
  const idx = name.lastIndexOf(".");
  return idx === -1 ? "" : name.slice(idx).toLowerCase();
}

function joinPath(base: string, part: string): string {
  if (!base || base === ".") return normalizeRepoRelative(part);
  return normalizeRepoRelative(`${base}/${part}`);
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
