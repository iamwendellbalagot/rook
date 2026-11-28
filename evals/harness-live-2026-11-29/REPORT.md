# Live Rook harness probe (2026-11-29)

## Scope and setup

- One fresh two-file bug fix, run in disposable Git workspaces with `openai/gpt-6-luna` at medium thinking. The task, starter code, public test and separate assessor-controlled acceptance test are in this directory. No repository source files were edited by either agent.
- The starter passes 1/3 independent acceptance tests. Both agents received the same `PROMPT.md`. Only `src/cache.mjs` and `src/service.mjs` may change. The independent test file is outside each agent workspace.
- The user authorized GPT Luna through their subscription; the run was limited to 16 model requests. Rook used its saved OpenAI OAuth credential. OpenCode reported a stored OpenAI integration, but its credential/billing channel was not independently confirmed.
- These are one-off exploratory observations, not a blinded or representative benchmark. The OpenCode comparison below is **invalid** because it used the wrong workspace.

## Retained attempts

| Attempt                       |                         Requests/steps | Outcome                                                                                                                                                                                                                                                                                              |
| ----------------------------- | -------------------------------------: | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rook, over-restrictive runner |                    2 provider requests | Runner's exact-command guard denied harmless `rg --files`; no edits. This is an evaluation-guard failure, not a Rook policy finding. See `result-rook-guarded.json`.                                                                                                                                 |
| Rook, normal tool policy      |   6 provider requests, 7 tools, 18.4 s | Changed only both allowed files. Independent acceptance: **3/3 pass**. Rook's public test invocation required one-time approval; the runner denied it. Its last provider request was aborted at the request limit, so the agent provided no final explanation. See `result-rook.json`.               |
| OpenCode, invalid workspace   | 7 observed `step_start` events, 26.9 s | OpenCode targeted the calling Rook repository rather than its isolated fixture. File reads failed, no fixture files changed, and independent acceptance remained **1/3 pass**. The runner stopped at step seven. Its last event was a transport error after termination. See `result-opencode.json`. |

Total observed: 8 Rook provider requests plus 7 OpenCode model steps, within the 16-request ceiling. A started step does not prove a completed provider request. No attempt was replaced or scored as a valid OpenCode baseline.

Rook's complete changed source is in `rook-solution/`. It replaced the ambiguous key with `JSON.stringify([tenantId, userId])`. It removes a rejected promise only if that promise remains the cache entry, preserving concurrent sharing.

## Findings and next test

1. Rook completed this small multi-file repair within six requests; independent checks confirm correctness and scope. This single case does not establish overall capability or superiority.
2. **Improvement candidate:** When a noninteractive runner exhausts its provider-request cap, Rook leaves an aborted assistant message without a final user-facing status. The host can still inspect the patch and checks. Consider a deterministic runner-generated summary of edits, verification and blockers at termination. Do not spend another provider request merely to summarize.
3. **Evaluation isolation fix required:** The OpenCode child inherited `OPENCODE_SESSION_ID`. Despite a disposable `cwd` and `--standalone`, its tools used the calling repository. `run-opencode.mjs` now removes that variable and rejects tool paths outside its fixture, but the corrected runner has **not** been rerun. Verify effective project/cwd before spending another request, and require a new budget for a valid paired trial.
4. Rook's test approval was denied by the evaluation runner, not by its normal interactive user flow. A future test must preapprove only the exact public test command, or score blocked verification separately. Do not treat the denied test as a functional failure of the fix.

No Claude Code CLI was installed. Neither agent made changes to the user's main workspace except for the evaluation artifacts and this report.
