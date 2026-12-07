import { createHash } from "node:crypto";

export interface TrackedFileSnapshot {
  mtimeMs: number;
  hash: string;
}

/**
 * Tracks `(mtimeMs, sha256)` for files read or written within a Rook session
 * so `edit` / `write` can reject stale mutations when a file changed externally
 * (e.g., edited in Laplace's Monaco editor or by another process).
 */
export class FileReadTracker {
  private readonly snapshots = new Map<string, TrackedFileSnapshot>();
  /** Hash of the text returned for each `read` window still present in context. */
  private readonly windows = new Map<string, string>();

  record(
    resolvedPath: string,
    content: string | Buffer,
    mtimeMs: number,
  ): void {
    this.snapshots.set(resolvedPath, {
      mtimeMs,
      hash: sha256(content),
    });
  }

  has(resolvedPath: string): boolean {
    return this.snapshots.has(resolvedPath);
  }

  /**
   * Throws an actionable error if `resolvedPath` was previously read in this
   * session and its current disk content no longer matches the recorded hash.
   */
  assertNotStale(
    resolvedPath: string,
    currentContent: string | Buffer,
    displayPath: string,
  ): void {
    const previous = this.snapshots.get(resolvedPath);
    if (!previous) return;
    const currentHash = sha256(currentContent);
    if (currentHash !== previous.hash) {
      throw new Error(
        `File '${displayPath}' changed on disk since it was last read in this session. Call read() on '${displayPath}' to inspect the latest contents before editing.`,
      );
    }
  }

  /**
   * Returns true when this exact window was already returned with identical content
   * and that output is still in context. Otherwise records it and returns false.
   */
  observeWindow(windowKey: string, content: string | Buffer): boolean {
    const hash = sha256(content);
    if (this.windows.get(windowKey) === hash) return true;
    this.windows.set(windowKey, hash);
    return false;
  }

  /** Forgets returned windows after compaction; edit/write staleness checks are kept. */
  forgetReadWindows(): void {
    this.windows.clear();
  }

  clear(): void {
    this.snapshots.clear();
    this.windows.clear();
  }
}

function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}
