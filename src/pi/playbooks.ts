import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { defineTool } from "../runtime/types.js";
import { Type } from "typebox";
import type { TaskChecklistItem } from "./task-checklist.js";

export const PLAYBOOK_TOOL_NAME = "rook_playbook";
const MAX_PLAYBOOK_BYTES = 16 * 1024;
const MAX_CUSTOM_PLAYBOOKS = 12;

export interface RookPlaybook {
  name: string;
  description: string;
  steps: string[];
  rules: string;
  readOnlySafe?: boolean;
  source: "builtin" | "project";
}

export const BUILTIN_PLAYBOOKS: readonly RookPlaybook[] = [
  {
    name: "bug-fix",
    description:
      "Root-cause investigation, pre-edit failure reproduction, minimal fix, and proof.",
    steps: [
      "Investigate root cause and callers",
      "Reproduce failure before editing",
      "Apply minimal root-cause fix",
      "Prove fix with fresh checks",
      "Self-interrogate diff for regressions",
    ],
    rules: [
      "Trace how and why the defect happens before touching files.",
      "Reproduce the failure with a focused test or check before editing when practical (state why if unavailable).",
      "Fix the underlying invariant; never mask symptoms or weaken existing test assertions.",
      "After the final edit, run focused checks proving the fix and check the diff against callers and edge cases.",
    ].join("\n"),
    source: "builtin",
  },
  {
    name: "feature",
    description:
      "Contract tracing, minimal modular implementation, behavior tests, and diff check.",
    steps: [
      "Trace existing patterns and contracts",
      "Sequence verifiable implementation steps",
      "Implement minimal matching solution",
      "Test behavior and edge cases",
      "Self-interrogate diff and run fresh checks",
    ],
    rules: [
      "Inspect existing helpers, types, and error handling so new code matches repository patterns.",
      "Test observable behavior and boundary conditions rather than internal implementation details.",
      "Avoid unrelated refactors, speculative abstractions, or extra dependencies.",
      "Run focused verification after the final edit and review the diff for missing companion updates.",
    ].join("\n"),
    source: "builtin",
  },
  {
    name: "refactor",
    description:
      "Caller mapping, baseline check, behavior-preserving cleanup, and regression proof.",
    steps: [
      "Map callers and existing invariants",
      "Confirm baseline checks before editing",
      "Apply behavior-preserving changes",
      "Prove zero regressions with fresh checks",
    ],
    rules: [
      "Identify all callers, state transitions, and public contracts before modifying code.",
      "Verify baseline tests/checks pass before refactoring.",
      "Keep scope tight; preserve observable behavior and never weaken tests to accommodate structural changes.",
      "Rerun focused verification after the final edit.",
    ].join("\n"),
    source: "builtin",
  },
  {
    name: "investigate",
    description:
      "Read-only trace of execution paths, git rationale, and cited evidence.",
    steps: [
      "Trace execution path (how)",
      "Check git and contract rationale (why)",
      "Report file:line evidence and unknowns",
    ],
    rules: [
      "Stay read-only and cite exact file:line locations for every claim.",
      "Separate directly observed behavior from inferences and note any unverified areas.",
    ].join("\n"),
    readOnlySafe: true,
    source: "builtin",
  },
];

/** Load built-in playbooks merged with optional symlink-safe `.rook/playbooks/*.md` overrides. */
export async function loadPlaybooks(cwd: string): Promise<RookPlaybook[]> {
  const rookDir = join(cwd, ".rook");
  const playbooksDir = join(rookDir, "playbooks");
  const custom: RookPlaybook[] = [];

  try {
    const rookStat = await lstat(rookDir);
    if (rookStat.isSymbolicLink() || !rookStat.isDirectory()) {
      return cloneBuiltins();
    }
    const dirStat = await lstat(playbooksDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return cloneBuiltins();
    }
    const entries = (await readdir(playbooksDir)).sort();
    for (const entry of entries) {
      if (custom.length >= MAX_CUSTOM_PLAYBOOKS) break;
      if (!entry.endsWith(".md")) continue;
      const rawName = entry.slice(0, -3).toLowerCase();
      if (!/^[a-z][a-z0-9-]{0,31}$/.test(rawName)) continue;
      const filePath = join(playbooksDir, entry);
      const fileStat = await lstat(filePath);
      if (
        fileStat.isSymbolicLink() ||
        !fileStat.isFile() ||
        fileStat.size > MAX_PLAYBOOK_BYTES
      ) {
        continue;
      }
      const content = await readFile(filePath, "utf8");
      if (Buffer.byteLength(content, "utf8") > MAX_PLAYBOOK_BYTES) continue;
      const parsed = parsePlaybookMarkdown(rawName, content);
      if (parsed) custom.push(parsed);
    }
  } catch {
    // Missing or unreadable `.rook/playbooks` falls back cleanly to built-ins.
  }

  if (custom.length === 0) return cloneBuiltins();
  const customNames = new Set(custom.map((item) => item.name));
  return [
    ...custom,
    ...BUILTIN_PLAYBOOKS.filter((item) => !customNames.has(item.name)).map(
      (item) => ({ ...item, steps: [...item.steps] }),
    ),
  ];
}

function cloneBuiltins(): RookPlaybook[] {
  return BUILTIN_PLAYBOOKS.map((item) => ({ ...item, steps: [...item.steps] }));
}

export function parsePlaybookMarkdown(
  name: string,
  markdown: string,
): RookPlaybook | undefined {
  const trimmed = markdown.trim();
  if (!trimmed) return undefined;

  let description = `Project playbook '${name}'.`;
  let frontmatterSteps: string[] = [];
  let body = trimmed;

  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(trimmed);
  if (fmMatch) {
    const fm = fmMatch[1] ?? "";
    body = (fmMatch[2] ?? "").trim();
    const lines = fm.split(/\r?\n/);
    let readingSteps = false;
    for (const line of lines) {
      const descMatch = /^description:\s*(.+)$/.exec(line.trim());
      if (descMatch?.[1]) {
        description = stripQuotes(descMatch[1].trim()).slice(0, 160);
        readingSteps = false;
        continue;
      }
      if (/^steps:\s*$/.test(line.trim())) {
        readingSteps = true;
        continue;
      }
      if (readingSteps) {
        const stepMatch = /^-\s+(.+)$/.exec(line.trim());
        if (stepMatch?.[1]) {
          const step = stripQuotes(stepMatch[1].trim()).slice(0, 120);
          if (step) frontmatterSteps.push(step);
        } else if (line.trim()) {
          readingSteps = false;
        }
      }
    }
  }

  const sectionSteps = frontmatterSteps.length
    ? frontmatterSteps
    : extractStepsSection(body);
  const steps = (
    sectionSteps.length
      ? sectionSteps
      : [
          "Investigate relevant code and constraints",
          "Apply minimal requested changes",
          "Verify behavior with focused checks",
        ]
  ).slice(0, 12);

  return {
    name,
    description: description || `Project playbook '${name}'.`,
    steps,
    rules: body || trimmed,
    source: "project",
  };
}

function extractStepsSection(body: string): string[] {
  const lines = body.split(/\r?\n/);
  let inSteps = false;
  const steps: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^##\s+steps\b/i.test(trimmed)) {
      inSteps = true;
      continue;
    }
    if (inSteps && /^##\s+/.test(trimmed)) break;
    if (!inSteps) continue;
    const item = /^(?:\d+[.)]|[-*])\s+(.+)$/.exec(trimmed)?.[1]?.trim();
    if (item) steps.push(item.slice(0, 120));
  }
  return steps;
}

function stripQuotes(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

export function buildPlaybookChecklist(
  playbook: RookPlaybook,
): TaskChecklistItem[] {
  return playbook.steps.slice(0, 12).map((title, index) => ({
    id: `${playbook.name}-${index + 1}`.slice(0, 40),
    title: title.slice(0, 120),
    status: index === 0 ? "in_progress" : "pending",
  }));
}

export function createPlaybookTool(
  getPlaybooks: () => readonly RookPlaybook[],
  onSeedChecklist: (tasks: TaskChecklistItem[]) => void,
) {
  const initial = getPlaybooks();
  const names = initial.map((p) => p.name).join(", ");
  return defineTool({
    name: PLAYBOOK_TOOL_NAME,
    label: "Select engineering playbook",
    description: `Load a structured engineering playbook and seed its workflow steps into rook_todo before doing non-trivial work. Available playbooks: ${names}.`,
    promptSnippet:
      "Select an engineering playbook to enforce investigation, reproduction, implementation, and verification steps.",
    parameters: Type.Object(
      {
        name: Type.String({ minLength: 1, maxLength: 32 }),
      },
      { additionalProperties: false },
    ),
    execute: async (_toolCallId, params) => {
      const playbooks = getPlaybooks();
      const target = params.name.trim().toLowerCase();
      const playbook = playbooks.find((item) => item.name === target);
      if (!playbook) {
        throw new Error(
          `Unknown playbook '${params.name}'. Available playbooks: ${playbooks.map((p) => p.name).join(", ")}.`,
        );
      }
      const tasks = buildPlaybookChecklist(playbook);
      onSeedChecklist(tasks);
      return {
        content: [
          {
            type: "text",
            text: [
              `Playbook '${playbook.name}' (${playbook.source}) activated and seeded into rook_todo (${tasks.length} steps):`,
              ...tasks.map(
                (task, idx) => `${idx + 1}. [${task.id}] ${task.title}`,
              ),
              "",
              "Rules:",
              playbook.rules,
            ].join("\n"),
          },
        ],
        details: {
          name: playbook.name,
          source: playbook.source,
          stepCount: tasks.length,
        },
      };
    },
  });
}
