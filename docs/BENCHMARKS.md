# Rook Benchmarks

## Live Model A/B Benchmark — Codebase Familiarity & Self-Healing Memory (2026-12-07)

Model: `openai / gpt-6-luna` (`GPT-6 Luna`), executed in isolated temporary git workspaces with `ROOK_HOME` isolated per run.

### 1. Cross-Layer Codebase Familiarity & Host Guardrails (Ask Mode)

Fixture: TypeScript + Rust repository (`src/core/wire.ts`, `src/services/ipc.ts`, `src/ui/panel.ts`, `tests/core/wire.test.ts`, and `src-tauri/src/bridge.rs` coupled only via commit co-change history and a Laplace `hostContext` guardrail/pinned link, with zero static imports). Prompt asked Rook to read `src/core/wire.ts` and identify callers, its test file, coupled native Rust file, and any guardrail/annotation.

| Configuration                                           | Tool calls | LLM requests | Wall time | Input tokens | Cache read | Guardrail recalled? |
| ------------------------------------------------------- | ---------: | -----------: | --------: | -----------: | ---------: | ------------------- |
| Baseline (no orientation, no index, no scoped memory)   |         11 |            4 | 12,887 ms |       12,765 |      8,576 | No (missed)         |
| Enabled (`CodebaseIndex` + orientation + `hostContext`) |          6 |            7 | 15,073 ms |       22,648 |     15,232 | Yes (exact)         |

- Tool count dropped **45%** (`11 -> 6`, eliminating `rook_map` and `rook_inspect` probing; `rook_search` dropped `4 -> 1`).
- Baseline missed the workspace guardrail completely; Enabled surfaced _"Keep `schema_version` synced with Rust's serde `NativePacket`"_ cleanly on the first read.

### 2. Zero-Friction Error Capture & Repeat Fix Recall (Build Mode)

Fixture: Node repo where `npm test` fails with `Error: ERR_UNSEALED_MODE` unless `APP_MODE=sealed npm test` is used; follow-up runs asked Rook to run `npm test` without reading files first and fix the failing command.

| Run                                                     | Passed `npm test`? | Tools to first pass | Time to first pass | Total tools | Input tokens | Memory injected?    |
| ------------------------------------------------------- | ------------------ | ------------------: | -----------------: | ----------: | -----------: | ------------------- |
| Session 1 (Learn: `fail -> fix -> pass`)                | Yes                |                   3 |           5,641 ms |          14 |       71,888 | Captured (0 LLM)    |
| Session 2A (Fresh baseline, `NO_MEM`, 12 req cap)       | No (`null`)        |                   — |                  — |          11 |       53,550 | No                  |
| Session 2B (Fresh memory-assisted, `WITH_MEM`, 12 reqs) | Yes                |                   2 |           5,726 ms |           8 |       53,135 | Yes (`tool_result`) |

- Session 1 auto-captured `` `npm test` failed (`Error: ERR_UNSEALED_MODE`); succeeded with `APP_MODE=sealed npm test`. `` (`errorFingerprint: 9de23744583486cc`) on settle with zero approval prompts or extra LLM calls.
- On Session 2B, injecting `<rook_memory scope="error">` on the failing `bash` `tool_result` led `gpt-6-luna` to pass in **2 tool calls (`5,726 ms`)**, compared to stalling across 11 tools / 12 requests without memory.
- In a separate multi-line log check (`25` `Step N/25 verifying module...` lines before the trailing error), `extractErrorSignature` extracted the final error line and captured `` `node check.mjs` failed (`Error: ERR_PROTOCOL_TOKEN_MISMATCH expected sealed runtime prefix`) and passed after editing `src/runtime-meta.json`. `` (`errorFingerprint: ee6904f85b99ab0e`).
- **Observed Build-loop caveat:** Even after the fix passed in `< 6s`, Rook's Build `rook_playbook` / `rook_task` / `completionGuard` loop added extra verification turns (`~20s` trailing `rook_inspect` / `read` calls). Memory accelerates discovery and resolution; Build-loop exit criteria remain an orthogonal optimization target.

---

# Offline Memory Retrieval Benchmark (Deterministic Fixture)

Generated: 2026-11-17T12:00:00.000Z (fixed fixture timestamp)

This is a deterministic offline retrieval benchmark, not a model-task success study. The disabled baseline injects no Rook context; enabled results measure retrieval precision/recall and estimated context tokens. No provider calls or network access are used.

## Fixture and cases

Three isolated fixtures: `repo-a` contains an AuthService decision, a bounded retry convention, and stale CookieSession evidence; `repo-b` contains conflicting AuthService/cookie claims; `repo-c` contains an unrelated LedgerRouter architecture. Thirty-seven prompts cover fresh architecture, convention, decision recall, stale architecture, after-fix behavior, off-topic and ambiguous-term abstention, and cross-repository/security-injection queries.

| Group                          | Prompts | Baseline retrieved | Memory expected hits | Memory false retrievals | Memory tokens |
| ------------------------------ | ------: | -----------------: | -------------------: | ----------------------: | ------------: |
| fresh architecture             |       5 |                  0 |                    5 |                       0 |           720 |
| convention recall              |       5 |                  0 |                    5 |                       0 |           745 |
| decision recall                |       5 |                  0 |                    5 |                       0 |           720 |
| stale architecture             |       5 |                  0 |                    0 |                       0 |             0 |
| after-fix behavior             |       5 |                  0 |                    5 |                       0 |           720 |
| off-topic abstention           |       5 |                  0 |                    0 |                       0 |             0 |
| ambiguous term abstention      |       2 |                  0 |                    0 |                       0 |             0 |
| cross-repository and injection |       5 |                  0 |                    0 |                       0 |             0 |

## Comparison

| Mode            | Precision@K | Recall@K | False retrieved memories | Estimated context tokens |
| --------------- | ----------: | -------: | -----------------------: | -----------------------: |
| Memory disabled |           — |     0.0% |                        0 |                        0 |
| Memory enabled  |      100.0% |   100.0% |                        0 |                     2905 |

## Cases needing review

All labeled cases matched their expected memory IDs.

## Limitations

This harness does not compare generated answers, task correctness, latency, API cost, or file-read counts. It verifies the memory retrieval layer only; model quality claims require a controlled provider run with identical prompts, tools, repository state, and scoring. Expected IDs are fixture labels, not human-graded answer quality.
