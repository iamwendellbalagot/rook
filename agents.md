# Agent Instructions

## 1. Workflow & Testing Discipline

- Commit all completed work before finishing and update root `status.md` for handoffs (current state, completed work, pending tasks).
- Do not push or publish (`npm publish`) without explicit authorization. Do not implement `plan.md` until explicitly asked. Preserve user-owned untracked files, `evals/`, and `THIRD_PARTY_NOTICES.md`.
- Be aggressive and minimal in implementation. **Create and run ONLY the tests necessary to verify the specific files and features you changed** (e.g., `npx vitest run <test-file>` plus `npm run typecheck` / `npm run build` as needed). Do **not** run full test suites or unrelated checks unless fixing a concrete cross-cutting failure.
- **Native SQLite ABI note:** `tests/pty/` and tests touching `better-sqlite3` require a Node binary matching the ABI compiled into `node_modules/better-sqlite3/build/Release/better_sqlite3.node`. Running against a mismatched system/nvm Node triggers an `NODE_MODULE_VERSION` error unrelated to code correctness.

## 2. Repository Map & Editing Conventions

- **Entry & Packaging:** `src/cli.ts`, `src/index.ts`, `bin/rook.mjs`. Node `>=22.19.0`.
- **Native Runtime (`src/runtime/`):** Rook owns its agent runtime directly (no `@earendil-works/pi-coding-agent` dependency):
  - **Adapter isolation:** Keep `@earendil-works/pi-ai` strictly isolated behind `src/runtime/pi-ai-adapter.ts` so the LLM transport layer remains replaceable.
  - **Gateway & Helpers:** `rook-agent-gateway.ts` + `gateway-helpers.ts` manage sessions, `85%` threshold compaction, skill command expansion (`/skill-name`), loop guards, and telemetry. Preserve `AgentGateway` interfaces.
  - **Execution & Tools:** `agent-loop.ts` executes consecutive read-only tools concurrently while serializing mutating, shell (`bash-tool.ts`), and MCP (`mcp-manager.ts`) calls. File state tracking (`file-state.ts`), syntax checks (`syntax-check.ts`), and `fs-tools.ts` live under `src/runtime/tools/`.
- **JSON-RPC Protocol (`src/protocol/`):** `stdio.ts`, `stdio-helpers.ts`, `capabilities.ts`, `event-journal.ts`.
  - Sibling `../laplace` (`src-tauri/src/rook_service.rs`, `src/features/shell/use-rook-event-stream.ts`) consumes this stdio JSON-RPC protocol and `~/.pi/agent/{models,auth,mcp}.json` + `.pi/mcp.json`. Keep RPC method names, auth prompts, and `AgentEvent` shapes backward-compatible unless updating both repos intentionally.
- **Policies, Extensions & PLYTH (`src/policy/`, `src/pi/`, `src/memory/`, `src/repo/`):**
  - Execution rules, approval persistence, completion guards, and read-only review logic live in `src/pi/` and `src/policy/`.
- **Interactive TUI (`src/tui/`):** Keep `rook-tui.ts` focused on orchestration/state; place reusable widgets, panels, and formatters in `src/tui/components.ts`, `src/tui/formatters.ts`, or dedicated helpers.
- **Tarball & OAuth Patching:**
  - `package.json` `"files"` explicitly scopes what ships in `rook-agent` (`assets/rook-oauth-page/`, `bin/`, `dist/`, `scripts/patch-pi-oauth-page.mjs`, `README.md`, `models.example.json`, `THIRD_PARTY_NOTICES.md`). Keep `docs/` and `src/eval/**` out of `dist/` (`tsconfig.build.json`) and out of `"files"`.
  - `scripts/patch-pi-oauth-page.mjs` patches `@earendil-works/pi-ai` during `postinstall` and `build` using `import.meta.resolve`; test changes to OAuth callback UI via `tests/scripts/patch-pi-oauth-page.test.ts`.

## 3. Persisted Harness Direction (supersedes sandbox roadmap)

The user authorized a Claude Code-class workflow with OpenCode-style permissions and policies, using host shell execution instead of built-in OS sandboxing:

- Tool permissions use ordered allow/ask/deny rules; broader-authority policies can hard-deny project rules and saved approvals. Repository guidance is never permission authority.
- Host commands have the user's filesystem/network authority. Shell inspection is best-effort approval routing, not isolation. Do not silently migrate sandbox auto-allows to host grants.
- Default shell and external-directory access require approval. Persist explicit exact project approvals outside repository content and support revocation. Plan mode blocks shell, mutations, MCP, and unknown effects.
- Focus improvements on verification freshness, streaming output, process supervision, scoped instructions, search, durable handoffs/recovery, client replay, background jobs, and bounded delegation.
- Keep PLYTH opt-in and core installation independent of a sibling checkout. No effectiveness claims without held-out evidence.
- Editing subagents and comparative provider evaluations remain gated on validated ownership/recovery and explicit provider budget. Never claim Claude Code parity from unit tests.
- Preserve Apache-2.0 attribution/notices (`THIRD_PARTY_NOTICES.md`) for adapted sandbox code retained for optional language-server infrastructure.
