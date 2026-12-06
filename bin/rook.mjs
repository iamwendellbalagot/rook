#!/usr/bin/env node
import { existsSync, readdirSync, statSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execSync } from "node:child_process";

const args = process.argv.slice(2);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = resolve(root, "src");
const distEntry = resolve(root, "dist/index.js");

if (existsSync(srcDir)) {
  const distMtime = existsSync(distEntry) ? statSync(distEntry).mtimeMs : 0;
  let maxSrcMtime = 0;
  try {
    const entries = readdirSync(srcDir, {
      recursive: true,
      withFileTypes: true,
    });
    for (const entry of entries) {
      if (entry.isFile()) {
        const m = statSync(
          join(entry.parentPath || entry.path, entry.name),
        ).mtimeMs;
        if (m > maxSrcMtime) maxSrcMtime = m;
      }
    }
  } catch {}

  if (maxSrcMtime > distMtime) {
    try {
      execSync("npm run build", { cwd: root, stdio: "ignore" });
    } catch {}
  }
}

const { main } = await import("../dist/index.js");

main(args).catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`rook: ${message}`);
  process.exitCode = 1;
});
