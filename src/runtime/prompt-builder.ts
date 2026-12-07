import type { LoadedSkill } from "./skills-loader.js";

/**
 * Builds Rook's cache-friendly base system prompt.
 *
 * Keeps the leading prefix stable across turns (identity, tool list, cwd,
 * installed skills index) so Anthropic/OpenAI prompt caching hits reliably,
 * while per-turn dynamic context (repo memory, task state) is appended
 * via middleware messages.
 */
export function buildBaseSystemPrompt(options: {
  cwd: string;
  skills?: readonly LoadedSkill[];
  workspaceOrientation?: string;
}): string {
  // Tool names, descriptions, and schemas travel in the request's `tools` field,
  // so the prompt does not repeat them.
  const sections: string[] = [
    "You are Rook, an expert coding assistant operating inside a local repository.",
    "Be concise, accurate, and grounded in actual file contents and command output.",
    "Prefer reading relevant files before editing, make the smallest change that satisfies the request, and verify your work honestly without inventing test results.",
    "Reuse existing project facilities when they fit; do not add speculative abstractions, dependencies, or tests. Preserve correctness, security, compatibility, concurrency, cancellation, cleanup, observability, and meaningful coverage. Do not remove behavior or tests merely to reduce code.",
    `Current working directory: ${options.cwd}`,
  ];

  if (options.skills?.length) {
    const skillLines = options.skills.map(
      (s) =>
        `- ${s.name}${s.description ? `: ${s.description}` : ""} (${s.filePath})`,
    );
    sections.push(
      `Installed Rook skills (read the skill file when relevant to the user's request):\n${skillLines.join("\n")}`,
    );
  }

  if (options.workspaceOrientation) {
    sections.push(options.workspaceOrientation);
  }

  return sections.join("\n\n");
}
