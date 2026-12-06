import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import {
  defaultDatabasePath,
  RookStore,
  type MemoryEntry,
} from "../db/store.js";
import type { InlineExtension } from "../runtime/types.js";
import { resolveWorkspace, type WorkspaceContext } from "../repo/workspace.js";
import { MemoryCaptureManager } from "./capture.js";
import { CodebaseIndex, syncCodebaseIndex } from "./codebase-index.js";
import {
  createScopedMemoryExtension,
  type HostContextData,
} from "./context.js";

const MAX_ORIENTATION_CHARS = 1_200;
const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "target",
  "build",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  ".venv",
  "venv",
  "coverage",
  "__pycache__",
]);

export interface HostAnnotationHint {
  targetKind: string;
  targetKey: string;
  summary: string;
}

export async function buildWorkspaceOrientation(options: {
  cwd: string;
  index?: CodebaseIndex;
  pinnedMemories?: readonly MemoryEntry[];
  hostAnnotations?: readonly HostAnnotationHint[];
}): Promise<string> {
  const sections: string[] = [];

  if (options.index && options.index.size > 0) {
    const subsystems = options.index.summarizeSubsystems(6);
    if (subsystems.length > 0) {
      const lines = subsystems.map((sub) => {
        const hubs = sub.hubs
          .map((hub) => {
            const syms = hub.symbols.length
              ? ` (${hub.symbols.slice(0, 3).join(", ")})`
              : "";
            return `${hub.path}${syms}`;
          })
          .join("; ");
        return `- ${sub.name} [${sub.fileCount} files]: ${hubs}`;
      });
      sections.push(`Architecture & hubs:\n${lines.join("\n")}`);
    }
  } else {
    const dirs = await readShallowLayout(options.cwd);
    if (dirs.length > 0) {
      sections.push(`Top-level layout: ${dirs.join(", ")}`);
    }
  }

  const scripts = await readManifestScripts(options.cwd);
  if (scripts.length > 0) {
    sections.push(`Commands: ${scripts.join(" | ")}`);
  }

  const moduleNotes = (options.hostAnnotations ?? [])
    .filter((item) => item.targetKind !== "file" && item.summary.trim())
    .slice(0, 3)
    .map(
      (item) =>
        `- [${sanitizeInline(item.targetKey)}] ${truncate(sanitizeInline(item.summary), 120)}`,
    );
  if (moduleNotes.length > 0) {
    sections.push(`Workspace guardrails:\n${moduleNotes.join("\n")}`);
  }

  const pinned = (options.pinnedMemories ?? [])
    .filter((item) => item.pinned && item.status === "verified")
    .slice(0, 3)
    .map((item) => `- ${truncate(sanitizeInline(item.title), 140)}`);
  if (pinned.length > 0) {
    sections.push(`Pinned repo rules:\n${pinned.join("\n")}`);
  }

  if (sections.length === 0) return "";

  const body = sections.join("\n");
  const header = "<workspace_orientation>\n";
  const footer = "\n</workspace_orientation>";
  const available = MAX_ORIENTATION_CHARS - header.length - footer.length;
  return `${header}${truncate(body, available)}${footer}`;
}

async function readShallowLayout(cwd: string): Promise<string[]> {
  try {
    const entries = await readdir(cwd, { withFileTypes: true });
    return entries
      .filter(
        (entry) =>
          !IGNORED_DIRS.has(entry.name) && !entry.name.startsWith(".env"),
      )
      .sort(
        (a, b) =>
          Number(b.isDirectory()) - Number(a.isDirectory()) ||
          a.name.localeCompare(b.name),
      )
      .slice(0, 16)
      .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name));
  } catch {
    return [];
  }
}

async function readManifestScripts(cwd: string): Promise<string[]> {
  const discovered: string[] = [];

  try {
    const pkgPath = join(cwd, "package.json");
    const info = await lstat(pkgPath);
    if (info.isFile() && info.size < 64 * 1024) {
      const pkg = JSON.parse(await readFile(pkgPath, "utf8")) as {
        scripts?: Record<string, unknown>;
      };
      if (pkg.scripts && typeof pkg.scripts === "object") {
        const keys = Object.keys(pkg.scripts).slice(0, 8);
        if (keys.length) {
          discovered.push(`package.json: ${keys.join(", ")}`);
        }
      }
    }
  } catch {
    // Missing or unreadable package.json.
  }

  for (const manifest of [
    "Cargo.toml",
    "src-tauri/Cargo.toml",
    "pyproject.toml",
    "Makefile",
  ]) {
    try {
      const info = await lstat(join(cwd, manifest));
      if (info.isFile()) discovered.push(manifest);
    } catch {
      // Optional manifest not present.
    }
  }

  return discovered.slice(0, 6);
}

function sanitizeInline(value: string): string {
  return value
    .replace(/[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export interface CachedWorkspaceMemoryRuntime {
  store?: RookStore;
  codebaseIndex?: CodebaseIndex;
  workspaceOrientation: string;
  createScopedExtension: (
    onSupplied?: (ids: readonly string[]) => void,
  ) => InlineExtension;
}

/**
 * Fast, read-only runtime loader for ephemeral sessions (Inline Command,
 * X-Ray, Diff Lens, AI Review, Skill/PR Drafters). Reads existing SQLite
 * codebase index and memories without spawning git or walking the filesystem,
 * while still building orientation and serving host annotations/pinned links.
 */
export async function loadCachedWorkspaceMemoryRuntime(options: {
  cwd: string;
  hostContext?: HostContextData;
}): Promise<CachedWorkspaceMemoryRuntime> {
  const canonicalRoot = await realpath(options.cwd).catch(() => options.cwd);
  let store: RookStore | undefined;
  let repoId: string | undefined;
  let codebaseIndex: CodebaseIndex | undefined;
  let pinnedMemories: MemoryEntry[] = [];

  try {
    const dbPath = defaultDatabasePath();
    const dbInfo = await lstat(dbPath).catch(() => undefined);
    if (dbInfo?.isFile()) {
      store = await RookStore.open(dbPath);
      const repo = store.getRepositoryByCanonicalRoot(canonicalRoot);
      if (repo) {
        repoId = repo.id;
        const files = store.getIndexedFiles(repo.id);
        const coChanges = store.listCoChanges(repo.id);
        if (files.length > 0 || coChanges.length > 0) {
          codebaseIndex = new CodebaseIndex(files, coChanges);
        }
        pinnedMemories = store.listMemories(repo.id);
      } else {
        store.close();
        store = undefined;
      }
    }

    const workspaceOrientation = await buildWorkspaceOrientation({
      cwd: canonicalRoot,
      ...(codebaseIndex ? { index: codebaseIndex } : {}),
      pinnedMemories,
      ...(options.hostContext?.annotations
        ? { hostAnnotations: options.hostContext.annotations }
        : {}),
    });

    return {
      ...(store ? { store } : {}),
      ...(codebaseIndex ? { codebaseIndex } : {}),
      workspaceOrientation,
      createScopedExtension: (onSupplied) =>
        createScopedMemoryExtension({
          ...(store ? { store } : {}),
          ...(repoId ? { repoId } : {}),
          root: canonicalRoot,
          ...(codebaseIndex ? { codebaseIndex } : {}),
          ...(options.hostContext ? { hostContext: options.hostContext } : {}),
          readOnly: true,
          ...(onSupplied ? { onSupplied } : {}),
        }),
    };
  } catch (error) {
    store?.close();
    throw error;
  }
}

export interface WorkspaceMemoryRuntime {
  workspace: WorkspaceContext;
  store: RookStore;
  memoryCapture: MemoryCaptureManager;
  codebaseIndex: CodebaseIndex;
  workspaceOrientation: string;
  createScopedExtension: (
    onSupplied?: (ids: readonly string[]) => void,
  ) => InlineExtension;
}

/**
 * Shared startup setup for CLI/TUI and `--stdio` hosts. Opens SQLite WAL state,
 * reconciles file-evidence freshness with stat caching, updates the incremental
 * codebase index, and prepares the static session orientation string.
 */
export async function initializeWorkspaceMemoryRuntime(options: {
  cwd: string;
  hostContext?: HostContextData;
}): Promise<WorkspaceMemoryRuntime> {
  const workspace = await resolveWorkspace(options.cwd);
  const store = await RookStore.open();
  try {
    store.saveWorkspace(workspace.repository, workspace.snapshot);
    const memoryCapture = new MemoryCaptureManager(
      store,
      workspace.repository,
      workspace.snapshot,
    );
    await memoryCapture.refresh();
    const codebaseIndex = await syncCodebaseIndex(
      store,
      workspace.repository,
      workspace.snapshot,
    );
    const workspaceOrientation = await buildWorkspaceOrientation({
      cwd: options.cwd,
      index: codebaseIndex,
      pinnedMemories: store.listMemories(workspace.repository.id),
      ...(options.hostContext?.annotations
        ? { hostAnnotations: options.hostContext.annotations }
        : {}),
    });
    return {
      workspace,
      store,
      memoryCapture,
      codebaseIndex,
      workspaceOrientation,
      createScopedExtension: (onSupplied) =>
        createScopedMemoryExtension({
          store,
          repoId: workspace.repository.id,
          root: workspace.repository.root,
          codebaseIndex,
          ...(options.hostContext ? { hostContext: options.hostContext } : {}),
          ...(onSupplied ? { onSupplied } : {}),
        }),
    };
  } catch (error) {
    store.close();
    throw error;
  }
}
function truncate(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(0, maxChars - 1))}…`;
}
