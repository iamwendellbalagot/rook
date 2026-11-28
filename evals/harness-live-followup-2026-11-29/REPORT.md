# GPT-6 Luna Rook versus OpenCode follow-up (2026-11-29)

## Protocol and limits

- User authorized up to **40 additional model requests** after the earlier `evals/harness-live-2026-11-29/` probe. This follow-up used **38 observed starts**: 5 isolation preflight steps, 2 aborted OpenCode task steps, 12 matched OpenCode steps, and 19 Rook provider requests.
- Both agents used GPT-6 Luna at medium thinking, the same prompt and fresh disposable Git workspaces for each paired task. Rook used `openai/gpt-6-luna`; OpenCode used `openai/gpt-6-luna#medium`. Rook's configured credential was OpenAI OAuth; OpenCode's stored integration billing channel was not independently confirmed.
- The first paired bug task reuses the previous fixture but has two fresh, matched runs. The second task tests read-only code discovery with a seeded uncommitted edit. The third tests a single-file bug with a separately held independent acceptance suite. Each original attempt, including aborted isolation checks, remains recorded.
- The earlier wrong-workspace problem was reproduced. Removing `OPENCODE_SESSION_ID` alone did not prevent it. The runner then removed `OPENCODE`, set `PWD` to the fixture, and confirmed a tool-run `pwd` inside the fixture. Another attempt stopped after an absolute tool workdir failed a raw string check against the fixture's `/var` alias; the corrected guard compares canonical paths. This guard sees completed tool events, not a pre-execution security boundary. No original repository files were changed by a comparator run.

## Matched outcomes

| Task                                 | Rook                                                                                 | OpenCode                                                   | Independent outcome                                                                                                                                                                                    |
| ------------------------------------ | ------------------------------------------------------------------------------------ | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Two-file profile-loading fix         | 8 requests, 26.8 s; public test approved and passed; response aborted at request cap | 4 steps, 18.6 s; finished and reported public test passing | Both changed only allowed files; each passed 3/3 trusted tests.                                                                                                                                        |
| Retry-path discovery with dirty note | 7 requests, 22.2 s; finished                                                         | 4 steps, 18.5 s; finished                                  | Both traced the active imports, three-attempt cap, retryable methods/errors and unused legacy module with accurate file/line citations. Both preserved the sole pre-existing `notes/local.txt` change. |
| HTTP Retry-After parsing fix         | 4 requests, 13.0 s; finished; public test 1/1                                        | 4 steps, 13.2 s; finished; public test 1/1                 | Both changed only `src/retry-after.mjs`. Each passed 3/4 independent tests, failing the same malformed numeric header case: `-1` is parsed as a date rather than rejected as a negative number.        |

The third task starter passed 2/4 independent tests. Both agents' final messages claimed negative numeric values return `null`, but `parseRetryAfter("-1", 0)` returned `978278400000`. Both used `Date.parse` on a rejected numeric string. The public test did not cover this input. This is a shared correctness miss and an unsupported claim, not proof that one harness is better.

### Request accounting

- Isolation attempts: `preflight-opencode.json` (2), `preflight-opencode-verified.json` (1), and `preflight-opencode-isolated.json` (2): **5 OpenCode starts**.
- Aborted task-one isolation attempts: `task1-opencode.json` (2) and the previous root's invalid comparison, which belongs to the **earlier** 16-request budget, not this one.
- Completed/limited matched attempts: `task1-opencode-canonical.json` (4), `task1-rook.json` (8), `task2-opencode.json` (4), `task2-rook.json` (7), `task3-opencode.json` (4), `task3-rook.json` (4).
- **Total: 5 + 2 + 4 + 8 + 4 + 7 + 4 + 4 = 38** starts against 40. OpenCode `step_start` is an observed model step, not a guarantee of a completed billable request. No more inference was run.

Task prompts/fixtures are under `discovery/`, `header/`, and the previous root. Sanitized traces are in this directory. Exact resulting agent source files are in `solutions/`; they are not the repository's production source.

## Improvements worth considering

1. **Rook request-budget termination:** On the first paired task, Rook solved and verified the bug, but its eighth request hit the cap before it could return a final answer. A non-model host summary should surface changes, test results, blockers and incomplete status. This happened in both Rook coding probes, not in its completed discovery/short bug runs.
2. **Verification claims:** Both agents missed the negative numeric/date ambiguity while reporting the requirement as met. For critical input formats, provide focused edge-case tests or allow bounded direct probes, then distinguish public-test success from full requirement verification. This does not identify a Rook-specific defect.
3. **Comparison isolation:** Sanitize nested-agent environment before launch, verify tool cwd, and enforce workspace isolation before tool execution. A post-hoc event guard is not sufficient. Do not count the earlier wrong-workspace run as an OpenCode failure.

Three small tasks are insufficient for broad agent-quality, speed, cost or Claude Code parity claims. No Claude Code CLI was available. Pre-existing untracked user files in the main workspace were not touched.
