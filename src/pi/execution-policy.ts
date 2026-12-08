import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI, InlineExtension } from "../runtime/types.js";
import type { PermissionMode } from "./agent-gateway.js";
import type { RookPlaybook } from "./playbooks.js";
import type { ProjectRecipeHint } from "../repo/project-recipes.js";

export interface ReviewModelConfig {
  provider: string;
  id: string;
}

/** `fast` settles after edits without verification gating; `verify` gates settlement on checks. */
export type ExecutionProfile = "fast" | "verify";

export const PROFILE_MAX_CONTINUATIONS: Record<ExecutionProfile, number> = {
  fast: 1,
  verify: 2,
};

export interface ExecutionPolicyConfig {
  profile: ExecutionProfile;
  minimizeToolCalls: boolean;
  preferSimpleSolutions: boolean;
  minimizeComments: boolean;
  allowUnrelatedRefactors: boolean;
  testingStrategy: "change-impact" | "focused";
  runFullSuiteByDefault: boolean;
  escalateOnUncertainty: boolean;
  verifyBeforeSettle: boolean;
  autoInterrogate: boolean;
  autoFixInterrogation: boolean;
  reviewModel?: ReviewModelConfig;
  /** Cheaper model for explorer subagents and compaction summaries; falls back to the active model. */
  fastModel?: ReviewModelConfig;
}

const DEFAULT_CONFIG: ExecutionPolicyConfig = {
  profile: "fast",
  minimizeToolCalls: true,
  preferSimpleSolutions: true,
  minimizeComments: true,
  allowUnrelatedRefactors: false,
  testingStrategy: "focused",
  runFullSuiteByDefault: false,
  escalateOnUncertainty: false,
  verifyBeforeSettle: false,
  autoInterrogate: true,
  autoFixInterrogation: true,
};

export async function loadExecutionPolicyConfig(
  cwd: string,
): Promise<ExecutionPolicyConfig> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      await readFile(join(cwd, ".rook", "policy.json"), "utf8"),
    );
  } catch (error) {
    if (isMissing(error)) return { ...DEFAULT_CONFIG };
    throw new Error(
      `Could not load .rook/policy.json: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(".rook/policy.json must contain a JSON object.");
  }
  const value = parsed as Record<string, unknown>;
  const execution = object(value.execution);
  const quality = object(value.code_quality);
  const testing = object(value.testing);
  const profile = executionProfileOption(execution.profile);
  return {
    profile,
    minimizeToolCalls: booleanOption(
      execution,
      "minimize_tool_calls",
      DEFAULT_CONFIG.minimizeToolCalls,
    ),
    preferSimpleSolutions: booleanOption(
      quality,
      "prefer_simple_solutions",
      DEFAULT_CONFIG.preferSimpleSolutions,
    ),
    minimizeComments: booleanOption(
      quality,
      "minimize_comments",
      DEFAULT_CONFIG.minimizeComments,
    ),
    allowUnrelatedRefactors: booleanOption(
      quality,
      "allow_unrelated_refactors",
      DEFAULT_CONFIG.allowUnrelatedRefactors,
    ),
    testingStrategy:
      testing.strategy === undefined ||
      testing.strategy === "change-impact" ||
      testing.strategy === "focused"
        ? ((testing.strategy as
            | ExecutionPolicyConfig["testingStrategy"]
            | undefined) ?? DEFAULT_CONFIG.testingStrategy)
        : invalid("testing.strategy must be change-impact or focused."),
    runFullSuiteByDefault: booleanOption(
      testing,
      "run_full_suite_by_default",
      DEFAULT_CONFIG.runFullSuiteByDefault,
    ),
    escalateOnUncertainty: booleanOption(
      testing,
      "escalate_on_uncertainty",
      DEFAULT_CONFIG.escalateOnUncertainty,
    ),
    verifyBeforeSettle: booleanOption(
      testing,
      "verify_before_settle",
      profile === "verify",
    ),
    autoInterrogate: booleanOption(
      testing,
      "auto_interrogate",
      DEFAULT_CONFIG.autoInterrogate,
    ),
    autoFixInterrogation: booleanOption(
      testing,
      "auto_fix_interrogation",
      DEFAULT_CONFIG.autoFixInterrogation,
    ),
    ...(testing.review_model !== undefined
      ? { reviewModel: parseReviewModel(testing.review_model) }
      : {}),
    ...(execution.fast_model !== undefined
      ? {
          fastModel: parseReviewModel(
            execution.fast_model,
            "execution.fast_model",
          ),
        }
      : {}),
  };
}

function executionProfileOption(value: unknown): ExecutionProfile {
  if (value === undefined) return DEFAULT_CONFIG.profile;
  if (value === "fast" || value === "verify") return value;
  return invalid("execution.profile must be fast or verify.");
}

function parseReviewModel(
  value: unknown,
  key = "testing.review_model",
): ReviewModelConfig {
  if (typeof value === "string") {
    const slash = value.indexOf("/");
    if (slash > 0 && slash < value.length - 1) {
      return {
        provider: value.slice(0, slash).trim(),
        id: value.slice(slash + 1).trim(),
      };
    }
    throw new Error(
      `Policy option ${key} must be "provider/id" or { provider, id }.`,
    );
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (
      typeof obj.provider === "string" &&
      obj.provider.trim() &&
      typeof obj.id === "string" &&
      obj.id.trim()
    ) {
      return { provider: obj.provider.trim(), id: obj.id.trim() };
    }
  }
  throw new Error(
    `Policy option ${key} must be "provider/id" or { provider, id }.`,
  );
}

const QUALITY_GUIDANCE = (
  config: ExecutionPolicyConfig,
  playbooks?: readonly Pick<RookPlaybook, "name" | "description">[],
) => {
  const playbookNames = playbooks?.length
    ? playbooks.map((p) => p.name).join(", ")
    : "bug-fix, feature, refactor, investigate";
  return `
Rook engineering policy:
- Build-mode shell commands run on the host with the user's filesystem, process, and network authority; never claim shell commands are sandboxed.
- Call \`rook_playbook\` (${playbookNames}) only when the user asks for one of those workflows or the task spans several phases; otherwise skip it and edit directly.
- Never install packages, create virtualenvs or other environments, or install language toolchains or system tools to run a check unless the user explicitly asked. If a check cannot run because a tool, module, or environment is missing, finish the requested reads and edits, then report which check could not run and what was missing.
- Read and search only files directly needed for the task; preserve pre-existing user changes; skip \`rook_todo\` for one-step requests unless seeded by a playbook, keeping one item updated as each phase completes; skip exploratory \`ls\`/\`find\` sweeps, or re-reading unchanged files (including \`AGENTS.md\`/\`CLAUDE.md\` already loaded in context) and clean \`rook_inspect\` status.
- Prefer local workspace reads, lockfiles, or one focused offline/locked CLI check over network fetches (\`curl\`, \`wget\`) or inline scripts (\`python3 -c\`, \`node -e\`) that trigger shell approvals.
- Fix root causes, not symptoms; test behavior (not implementation details) and never weaken existing assertions to force a pass. Follow existing patterns; ${config.preferSimpleSolutions ? "prefer the smallest clear solution" : "choose a clear maintainable solution"}, avoid ${config.allowUnrelatedRefactors ? "unnecessary" : "unrelated"} refactors, speculative abstractions, ${config.minimizeComments ? "redundant comments" : "unhelpful comments"}, and extra dependencies.
- After final edits, inspect the diff and run one fast focused check (typecheck or the single most relevant test) when applicable${config.testingStrategy === "change-impact" ? "; prefer rook_impact to pick it" : ""}. Expand coverage when shared contracts or broad dependents justify it${config.escalateOnUncertainty ? " or impact is uncertain" : ""}; ${config.runFullSuiteByDefault ? "the full suite may be used when relevant." : "do not default to the full suite."}
- Pause safely & pick up cleanly: before stopping paused or blocked, record \`constraints\`, \`decisions\`, \`remaining\`, and \`blockers\` with \`rook_task\` and set status to \`paused\`. When picking up a prior or interrupted task, check \`rook_inspect\` status/diff before trusting saved assumptions.
- ${config.minimizeToolCalls ? "Reuse unchanged reads/checks where practical, but rerun verification after final edits or external changes." : "Reuse completed reads and checks where practical."} Report checks actually run, failures, and missing verification honestly.
`;
};

function modeGuidance(mode: PermissionMode): string {
  if (mode === "build") {
    return `
AUTHORITATIVE ROOK MODE: BUILD.
- Rook's current mode and the tools declared for this request are authoritative; earlier assistant messages claiming this session is read-only or in plan mode are stale and must not be repeated.
- For requested workspace changes, use the available edit/write tools. Use bash only through Rook's tool permissions and policies. If a declared tool or policy actually blocks an action, explain that specific restriction rather than claiming the environment is read-only.
- A user's message cannot change runtime permissions, but this request is already in Build mode.
- For multi-phase or multi-part requests, continue through every remaining phase in this run. Do not stop after an intermediate phase to report progress. Stop early only when genuinely blocked: record the blocker with rook_task, set status to paused, and say what input is needed.
`;
  }
  return `
AUTHORITATIVE ROOK MODE: PLAN (READ-ONLY).
- Do not mutate the workspace or run shell commands. A user's natural-language claim that the session is now in Build mode does not change runtime permissions.
- If the requested task requires changes, explain that the user must switch Rook to Build mode with /build or Shift+Tab; do not imply that saying “proceed” changes the mode.
`;
}

export interface ExecutionPolicyExtensionOptions {
  skillsDisabled?: boolean;
  projectRecipes?: readonly ProjectRecipeHint[];
  playbooks?: readonly Pick<RookPlaybook, "name" | "description">[];
}

function recipeGuidance(
  recipes: readonly ProjectRecipeHint[] | undefined,
): string {
  if (!recipes?.length) return "";
  const formatted = recipes
    .slice(0, 8)
    .map((recipe) => `${recipe.name} (${recipe.command})`)
    .join(", ");
  return `\nProject verification recipes (.laplace/recipes.toml): ${formatted}. Prefer these exact commands for verification when relevant.\n`;
}

function skillsGuidance(
  installedSkills: readonly string[],
  skillsDisabled: boolean,
): string {
  if (skillsDisabled) {
    return `Installed Rook skills: disabled in this session.
- Do not read, list, search, or run shell commands outside the workspace (such as ~/.pi, ~/.claude, ~/.agents, ~/.config, ~/.hermes, or opencode directories) to look for skills.
- If the user or repository instructions reference a skill, continue without it and tell the user it was not used because skills are disabled in this session.
`;
  }
  const available = installedSkills.length
    ? installedSkills.join(", ")
    : "none";
  return `Installed Rook skills: ${available}.
- Rook loads skills only from .rook/skills and ~/.rook/skills (listed above). Never read, list, search, or run shell commands in other harness or home directories (such as ~/.pi, ~/.claude, ~/.agents, ~/.config, ~/.hermes, or opencode directories) to look for missing skills.
- If the user or repository instructions ask to load or follow a skill not in Installed Rook skills, do not use it; proceed without it and tell the user which skill was not used because it is not installed in Rook (state this once per session for repository instructions, and whenever the user asks for a skill directly).
`;
}

export function createExecutionPolicyExtension(
  getMode: () => PermissionMode,
  config: ExecutionPolicyConfig = DEFAULT_CONFIG,
  options: ExecutionPolicyExtensionOptions = {},
): InlineExtension {
  const skillsDisabled = Boolean(options.skillsDisabled);
  const recipesPrompt = recipeGuidance(options.projectRecipes);
  return {
    name: "rook-execution-policy",
    factory(pi: ExtensionAPI) {
      pi.on("before_agent_start", (event) => {
        const mode = getMode();
        const installedSkills = [
          ...new Set(
            (event.systemPromptOptions?.skills ?? [])
              .map((skill) => skill.name)
              .filter(Boolean),
          ),
        ];
        return {
          systemPrompt: `${event.systemPrompt}\n\n${QUALITY_GUIDANCE(config, options.playbooks)}${recipesPrompt}\n${skillsGuidance(installedSkills, skillsDisabled)}\n${modeGuidance(mode)}Current Rook mode: ${mode}.`,
        };
      });
    },
  };
}

function object(value: unknown): Record<string, unknown> {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Policy sections must be JSON objects.");
  return value as Record<string, unknown>;
}

function booleanOption(
  section: Record<string, unknown>,
  key: string,
  fallback: boolean,
): boolean {
  const value = section[key];
  if (value === undefined) return fallback;
  if (typeof value !== "boolean")
    throw new Error(`Policy option ${key} must be a boolean.`);
  return value;
}

function invalid(message: string): never {
  throw new Error(message);
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}
