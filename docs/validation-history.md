# Validation history

This file preserves the dated acceptance logs that were previously embedded in the root README. The results are historical measurements and are intentionally not rewritten when current counts change.

## Validation (2026-12-18)

Remediation write-up (cleanup inventory + kept evidence): [`docs/remediation-report.md`](remediation-report.md).

Acceptance commands from the Week-1/4 checklist and results:

| Criterion | Command | Result |
|---|---|---|
| Unit/e2e suite | `npm test` | **Pass** — 37/37 (36 prior + FIND-1 regression). jj integration needs unrestricted `/tmp` (sandbox blocks `jj git init`). |
| Import boundaries | `npm run lint:imports` | **Pass** |
| Deterministic replay | `node src/cli/main.mjs replay --fixture fixtures/week1-hello.jsonl --workspace /tmp/demo --yes --json` | **Pass** — writes `hello.txt`, `validationOk: true` |
| Live OpenAI turn | `JJH_API_KEY=… node src/cli/main.mjs run "…" --provider openai --workspace <jj-repo> --json` | **Pass (exit 0)** after FIND-1; useful jj status needs a real jj workspace (not a plain git clone of jj sources) and `--yes`/`--auto-exec` for process tools |
| Live smoke | `JJH_API_KEY=… npm run smoke` | **Pass** — `smoke OK` |
| Tool inventory | `node src/cli/main.mjs tools` | **Pass** — 7 tools listed |
| Session validate | `node src/cli/main.mjs validate <session.jsonl>` | **Pass** on `~/.jjh/sessions/*.jsonl`. LLM fixtures under `fixtures/*.jsonl` are **not** session logs (expect `missing header`) |
| Retention scrub | `node src/cli/main.mjs scrub <session.jsonl> --now 2027-12-18T00:00:00Z --out scrubbed.jsonl` | **Pass** on a real session (streams/results scrubbed) |
| Record + replay | mock `--record fixtures/x.jsonl` then `replay --fixture fixtures/x.jsonl` | **Pass** |

> The counts above (37 tests, 7 tools) are that day's measurements and are left unchanged. The current figures are in the 2026-12-20 section below.

### Findings addressed

| ID | Severity | Description | Resolution |
|----|----------|-------------|------------|
| FIND-1 | Medium | Non-TTY `run` threw inside the approval prompt (`Cannot read properties of undefined (reading 'stdin')`), so process gates logged `PERMISSION_CHECK_FAILED` instead of a clean deny | Forward CLI `io` into `makeApprovalPrompt` and use `io?.stdin?.isTTY`; regression in `test/loop.e2e.test.mjs` |
| FIND-2 | Low | Docs treated LLM fixtures and session logs interchangeably for `validate`/`scrub` | Documented above; validate/scrub examples require a session path under `~/.jjh/sessions/` |

### How to re-verify

```sh
npm test
npm run lint:imports
node src/cli/main.mjs replay --fixture fixtures/week1-hello.jsonl --workspace /tmp/demo --yes --json
JJH_API_KEY=… npm run smoke
# After any run/replay, validate the session path printed in the final/session event:
node src/cli/main.mjs validate ~/.jjh/sessions/<id>.jsonl
```

## Validation (2026-12-19)

Follow-up after the 2026-12-18 table. Those earlier measurements are unchanged.

The 2026-12-19 checklist live run used a plain git clone of `jj` (no `.jj`). The harness exited 0, but `jj status` exited 1 (`There is no jj repo in "."`).

A colocated demo workspace was created with an uncommitted `notes.txt`. Recreate one anywhere (defaults to `/tmp/jj-demo`):

```sh
JJ="${JJ:-jj}"
DEMO="${DEMO:-/tmp/jj-demo}"
mkdir -p "$DEMO" && cd "$DEMO"
"$JJ" git init
"$JJ" config set --repo user.name "jjh-demo"
"$JJ" config set --repo user.email "jjh-demo@local"
printf '%s\n' 'jj-harness live demo workspace' > README.md
"$JJ" commit -m "seed demo workspace"
printf '%s\n' 'pending edit for status demo' > notes.txt
```

| Criterion | Command | Result |
|---|---|---|
| Live jj status | `JJH_API_KEY=… node src/cli/main.mjs run "Check jj status and summarize what changed" --provider openai --workspace "$DEMO" --json` | **Pass** — exit 0; `jj_status` exit 0; working copy added `notes.txt`; session `09d88d02-06bc-4168-9a25-8c290d60f59c` validated `OK (5 checks)` |

> The row above is that day's live measurement and is left unchanged. The current figures are in the 2026-12-20 section below.

## Validation (2026-12-20)

Follow-up after the 2026-12-19 table. Earlier measurements are unchanged.

`fixtures/x.jsonl` (recorded 2026-12-18, before `fs_edit`, `fs_grep`, `jj_log`, and `jj_undo` were added) was rejected by `replay` with `FIXTURE_DERIVATION_MISMATCH`: its `toolsHash` (`a5e53de4…`) no longer matched the current tool schemas (`7b8c26c6…`). It was re-recorded with the README mock command and now replays cleanly. The mock script was `[{"kind":"stream","text":"Recorded mock response."}]`.

| Criterion | Command | Result |
|---|---|---|
| Unit/e2e suite | `npm test` | **Pass** — 49/49 |
| Import boundaries | `npm run lint:imports` | **Pass** — 2/2 |
| Deterministic replay | `node src/cli/main.mjs replay --fixture fixtures/week1-hello.jsonl --workspace /tmp/demo --yes --json` | **Pass** — `validationOk: true`, writes `hello.txt` |
| Tool inventory | `node src/cli/main.mjs tools` | **Pass** — 11 tools listed |
| Fixture record + replay | `node src/cli/main.mjs run "record me" --provider mock --script script.json --record fixtures/x.jsonl` then `node src/cli/main.mjs replay --fixture fixtures/x.jsonl --workspace /tmp/ws --yes --json` | **Pass** — 1 step, `validationOk: true` |
| Live jj status | `JJH_API_KEY=… node src/cli/main.mjs run "Check jj status and summarize what changed" --provider openai --workspace "$DEMO" --json` | **Pass** — exit 0, 2 steps; `jj_status` reported the uncommitted `notes.txt` |
| Session validate | `node src/cli/main.mjs validate <session.jsonl>` | **Pass** — `OK (5 checks)` on the live session above |
| Session scrub | `node src/cli/main.mjs scrub <session.jsonl> --now 2027-12-18T00:00:00Z --out scrubbed.jsonl` | **Pass** — scrubbed 2 raw streams, 1 tool result; output is gitignored |
| Live smoke | `JJH_API_KEY=… npm run smoke` | **Pass** — `smoke OK` |

The two live rows (jj status, smoke) require `JJH_API_KEY`. Live session logs stay under `~/.jjh/sessions/` and are not committed.

### End-of-day state

After the pull requests merged that day, `main` was at `1b996a7`:

| Criterion | Command | Result |
|---|---|---|
| Unit/e2e suite | `npm test` | **Pass** — 57/57 |
| Import boundaries | `npm run lint:imports` | **Pass** — 2/2 |
| Tool inventory | `node src/cli/main.mjs tools` | **Pass** — 11 tools listed |
| CI on `main` | `gh run list --branch main --limit 1` | **Pass** — `test` and `test-macos` green — https://github.com/jeromeskiii/jj-harness/actions/runs/50730343772 |

Merged that day: #21 (fixture refresh + README validation section, `168cc37`), #13 (`--require-tool`, packaged-CLI verification, `test`/`test-macos` CI jobs, `fc8c9f0`), #22 (README test count, `7b1a753`), #14 (confinement, allowlist and rollback hardening, `1b996a7`). PR #14 also restored the executable bit on `src/cli/main.mjs`, which PR #13 had dropped to `100644`.

## Validation (2026-12-22)

Follow-up after the 2026-12-20 table. Earlier measurements are unchanged. Run on `main` at `63e3e976`.

| Criterion | Command | Result |
|---|---|---|
| Unit/e2e suite | `npm test` | **Pass** — 161/161 |
| Import boundaries | `npm run lint:imports` | **Pass** — 2/2 |
| Deterministic replay | `node src/cli/main.mjs replay --fixture fixtures/week1-hello.jsonl --workspace /tmp/demo --yes --json` | **Pass** — `validationOk: true`, 3 steps, wrote `hello.txt` |
| Tool inventory | `node src/cli/main.mjs tools` | **Pass** — 16 tools listed |
| Live jj status | `JJH_API_KEY=… node src/cli/main.mjs run "Check jj status and summarize what changed" --provider openai --workspace <jj-repo> --json` | **Pass** — exit 0, 2 steps; `jj_status` reported the uncommitted `notes.txt`; `validationOk: true`; cache hit rate 0.84 on step 2 |
| Recovery experiment | [`docs/recovery-experiment.md`](recovery-experiment.md) | **Pass** — per-mutation rollback retained the good edit (1 vs 0); 4 verifier calls vs 1; external side effect survived in both scopes |

The live row requires `JJH_API_KEY`; its session log stays under `~/.jjh/sessions/` and is not
committed. The recovery experiment is offline (`--provider mock`) and reproducible from the
documented commands.

### Live-run approval and immutability re-check (2026-12-22)

Follow-up on the same day, on `main` at `821010a` (harness code unchanged; this branch edits docs
only). It closes two gaps left by the live row above: that command exercised only a read-only tool
path, and the workspace was not hashed before the turn.

| Criterion | Command | Result |
|---|---|---|
| Byte-level workspace immutability | `run "Check jj status and summarize what changed" --provider openai --workspace <jj-repo> --json` (no `--yes`) | **Pass** — sha256+mtime manifest of all 96 files under the workspace identical before and after (manifest sha256 `ffd7252a…`); `jj op log` head unchanged (`98855ab20322`); only `jj_status` called (`read_only_auto_approve`); session `6f9b0617-e261-444d-ab0b-53b898b04b1d` validated `OK (5 checks)` |
| Process-tier denial without approval | mock script calling `jj_describe`, no `--yes`, disposable jj workspace | **Denied as designed** — `permission/approval` deny, `permission/decision` `prompt_denied` (`PERMISSION_DENIED`), `tool/result` `isError: true`; `jj log -r @` description stays unset |
| Process-tier approval with `--yes` | same mock script with `--yes` | **Allowed** — `permission/approval` allow, `permission/decision` `prompt_allow_call`, `tool/result` `isError: false`; `jj log -r @` shows the new description |
| Live process-tier approval | `run "Use the jj_describe tool to set the working-copy description to 'live approval probe', …" --provider openai --workspace <disposable jj-repo> --yes --json` | **Pass** — exit 0, 2 steps; `jj_describe` allowed (`prompt_allow_call`), `jj_status` readonly; new op `c0f9159d97af describe commit …`; working-copy files unchanged; session `915c6bb3-bb13-4a6a-982f-b86efb504cc5` validated `OK (5 checks)` |

The two live rows require `JJH_API_KEY`. Disposable workspaces were `/tmp` jj repos; the existing
demo jj workspace was used only for the read-only row.

## Validation (2026-12-31)

Follow-up on branch `feat/venice-instructions-agent-qa` (adds the `venice` provider, Headroom proxy URL, repo instruction injection, MCP server and agent-qa scaffolding). Earlier measurements are unchanged.

| Criterion | Command | Result |
|---|---|---|
| Unit/e2e suite | `npm test` | **Pass** — 210/210 |
| Docker sandbox with Blood | `JJH_DOCKER_JJ_IMAGE=jj-harness-sandbox:blood-test npm test` | **Pass** — image built from `Dockerfile` (Debian trixie + jj 0.48.0 + Blood 0.0.25 + Clang); in `--sandbox docker`, `blood check` returned `ok: check` and `blood test` returned `passed=1` (exit 0) |
| Project skill auto-injection | `run` in this repo (`--provider mock`) | **Pass** — session log has `context/instructions` for `AGENTS.md` (1158 B) then a 4837 B index of 26 skills (Superpowers 25 + Blood); full `SKILL.md` is read on demand; `--skills none` disables |
| Import boundaries | `npm run lint:imports` | **Pass** — 2/2 |
| Deterministic replay | `node src/cli/main.mjs replay --fixture fixtures/week1-hello.jsonl --workspace /tmp/demo --yes --json` | **Pass** — `validationOk: true`, 3 steps, wrote `hello.txt` |
| Tool inventory | `node src/cli/main.mjs tools` | **Pass** — 14 tools listed |
| Doctor (Venice) | `node src/cli/main.mjs doctor --provider venice` | **Pass** — all required checks green; model `deepseek-v4-1-flash-1017-uncensored`; workspace is a jj workspace |

The doctor row requires no network (`--online` validates the key). The live provider smoke remains the separate credentialed release check.

### Follow-up validation (2026-12-31, after PR #69 merge)

Earlier rows are unchanged; this covers the post-merge follow-ups (pinned Blood installer, skill provenance, review fixes).

| Criterion | Command | Result |
|---|---|---|
| Unit/e2e suite | `JJH_DOCKER_JJ_IMAGE=jj-harness-sandbox:followup-test npm test` | **Pass** — 217/217 |
| Instructions tests, hostile env | `JJH_INSTRUCTIONS=none JJH_SKILLS=none node --test test/instructions.test.mjs` | **Pass** — 5/5 |
| Import boundaries | `npm run lint:imports` | **Pass** — 2/2 |
| Docker image rebuild | `docker build -t jj-harness-sandbox:followup-test .` | **Pass** — pinned Blood installer verified by SHA-256; Docker jj/Blood tests green |
