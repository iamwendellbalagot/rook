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

  clear(): void {
    this.snapshots.clear();
  }
}

function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}
