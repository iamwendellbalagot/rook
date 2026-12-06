<p align="center">
  <img src="assets/rook-oauth-page/rook-wordmark-dark.png" width="240" alt="Rook" />
</p>

<p align="center">
  <strong>A terminal coding agent and JSON-RPC harness that knows your codebase, asks before touching files, and stops loops before they burn context.</strong>
</p>

<p align="center">
  <a href="https://github.com/iamwendellbalagot/rook/actions/workflows/build.yml">
    <img src="https://github.com/iamwendellbalagot/rook/actions/workflows/build.yml/badge.svg?branch=main" alt="Fast Check" />
  </a>
  <a href="https://www.npmjs.com/package/rook-agent">
    <img src="https://img.shields.io/npm/v/rook-agent?color=1f883d" alt="npm" />
  </a>
  <a href="LICENSE">
    <img src="https://img.shields.io/github/license/iamwendellbalagot/rook?color=222222" alt="MIT License" />
  </a>
</p>

---

Rook is a TypeScript coding agent and harness with its own native runtime, interactive terminal UI, and stdio JSON-RPC server (used as the embedded agent backend inside [Laplace](https://github.com/iamwendellbalagot/laplace)).

> **Host execution note:** Shell commands and local stdio MCP servers run directly on your host machine, not inside an OS sandbox. Permissions control whether a tool is allowed to start, not filesystem or network confinement. Review commands and repo scripts carefully, or run inside a container/VM when isolation is needed.

## What makes Rook different

- **Native runtime, zero bloat.** Owns its agent loop, session storage, 85%-threshold context compaction, bounded concurrent read-only tools, and structured task receipts (`src/runtime/`), keeping LLM transport isolated behind `pi-ai-adapter.ts`.
- **Incremental codebase index & self-healing memory.** Maintains an `(mtime, size)` SQLite symbol/import index and `git log` co-change graph (`src/memory/`), injects a compact static `<workspace_orientation>` brief at startup, surfaces callers, tests, co-changed files, and host annotations just-in-time on file reads, auto-captures `fail -> fix -> pass` gotchas via `plyth-core` error fingerprinting, and retires stale hints automatically.
- **Plan first, build deliberately.** Starts in Plan mode (`Shift+Tab` or `/build` switches to Build), blocking file edits, shell commands, and MCP calls until you are ready to change code.
- **Permission rules you can audit.** Ordered `allow` / `ask` / `deny` policies in `.rook/permissions.json` with out-of-repo saved grants (`/permissions`, `/permissions revoke ID`) — repository instructions (`AGENTS.md`, `CLAUDE.md`) never override policy.
- **Deterministic circuit breaker (`plyth-core`).** Watches edits and verification runs automatically (`createCircuitBreakerExtension`), tripping on same-region edit churn, `A -> B -> A` oscillation, repeated error ping-pong, and post-failure escape hatches before a loop burns your context.
- **Real verification & recovery.** Tracks observed edits vs dirty tree state, runs `/bug`, `/feature`, `/refactor`, and `/interrogate`, inspects diffs with `/diff`, and reverts supported file edits via `/undo`.

## Install

Requires **Node.js `>=22.19.0`**, **Git**, and **[ripgrep](https://github.com/BurntSushi/ripgrep)** (`rg`) for fast codebase search.

```sh
npm install --global rook-agent
rook
```

Or run from a source checkout:

```sh
npm ci
npm run build
node bin/rook.mjs --smoke
```

### Models & Credentials

Run `/login` inside Rook to authenticate with supported providers (stored in `~/.pi/agent/auth.json`) and `/model` to switch models. For custom OpenAI-compatible endpoints, add a workspace-root `models.json` referencing environment variables for API keys (never commit literal secrets; see [`models.example.json`](models.example.json)).

## Everyday Commands

| Command                            | Purpose                                                                      |
| ---------------------------------- | ---------------------------------------------------------------------------- |
| `/build`, `/plan` (`Shift+Tab`)    | Toggle between read-only Plan mode and editing Build mode                    |
| `/bug`, `/feature`, `/refactor`    | Guided engineering playbooks tailored to fix, build, or refactor tasks       |
| `/interrogate`, `/review`, `/diff` | Adversarial diff checks, read-only Git review, and live patch view           |
| `/explore`, `/architect`           | Isolated read-only research or design proposal in a fresh context            |
| `/agents [NAME TASK]`              | Run configured read-only research subagent profiles (`.rook/agents.json`)    |
| `/undo` / `/undo confirm`          | Preview or restore the latest supported file edit in the session             |
| `/permissions`, `/instructions`    | Inspect active permission grants or discovered `AGENTS.md`/`CLAUDE.md` files |
| `/new`, `/compact`, `/fork`        | Start fresh, compact context with notes, or branch the session               |
| `/memory ...`, `/skills`           | Inspect, verify, or promote repo memories (`AGENTS.md`) and skills           |
| `/steer`, `/cancel` (`Ctrl+C`)     | Redirect an active turn or stop work cleanly                                 |

For isolated work outside your active tree, manage detached clones with:

```sh
rook worktree create|list|diff|remove
rook --cwd /path/to/worktree
```

## Permissions Example

Configure project rules in `.rook/permissions.json` (user and system policies can still hard-deny project rules; see [`docs/PERMISSIONS.md`](docs/PERMISSIONS.md)):

```json
{
  "permissions": [
    { "action": "shell", "resource": "*", "effect": "ask" },
    { "action": "shell", "resource": "git status *", "effect": "allow" },
    { "action": "shell", "resource": "git push *", "effect": "deny" }
  ]
}
```

## Desktop & Automation Protocol (`--stdio`)

`rook --stdio [--cwd PATH] [--mode ask|build]` exposes a newline-delimited JSON-RPC interface used by desktop hosts like Laplace for session management, streamed `AgentEvent` telemetry, approval prompts, and provider/model selection. See [`docs/STDIO_PROTOCOL.md`](docs/STDIO_PROTOCOL.md).

## Development

```sh
npm run lint
npm run typecheck
npm run build
npm run smoke
npm run test:harness
```

Core test and benchmark scripts in `package.json`:

- `npm test` — full Vitest suite (requires `rg`; OS sandbox tests vary with container privileges on Linux)
- `npm run test:pty` / `npm run test:integration` — terminal TUI and SDK integration checks
- `npm run benchmark:memory` / `npm run benchmark:fts` — memory and SQLite FTS retrieval benchmarks

Further architecture, benchmark results, and reliability notes live in [`docs/BENCHMARKS.md`](docs/BENCHMARKS.md), [`docs/HARNESS_RELIABILITY.md`](docs/HARNESS_RELIABILITY.md), [`docs/HARNESS_PRINCIPLES.md`](docs/HARNESS_PRINCIPLES.md), and [`status.md`](status.md). Third-party attributions are in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

## License

[MIT](LICENSE)
