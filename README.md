# jj-harness (`jjh`)

A confined coding-agent harness implementing `TheHarnesGuide.md` for **Jujutsu (jj)** workspaces. Zero runtime dependencies, Node 24 ESM, headless CLI first.

Requires Node 24+ and the `jj` binary. Install `jj` on macOS with `brew install jj` (other platforms: https://github.com/jj-vcs/jj#installation). Then put `jj` on `PATH` or set `JJH_JJ_BIN` / `--jj-bin`. Live `jj status` needs a colocated jj workspace (`.jj` present).

## Quickstart

```sh
npm test                                  # full suite: all milestones + invariants + Docker sandbox

# Deterministic offline replay of the recorded Week-1/2 session (writes hello.txt)
node src/cli/main.mjs replay --fixture fixtures/week1-hello.jsonl --workspace /tmp/demo --yes --json

# Inspect / validate / scrub session logs (not LLM fixtures under fixtures/)
node src/cli/main.mjs validate ~/.jjh/sessions/<session-id>.jsonl
node src/cli/main.mjs scrub ~/.jjh/sessions/<session-id>.jsonl --now 2027-12-18T00:00:00Z --out scrubbed.jsonl

# Manage everything under ~/.jjh/sessions/ (prune is a dry run until --apply)
node src/cli/main.mjs sessions list --older-than 30
node src/cli/main.mjs sessions inspect <session-id>
node src/cli/main.mjs sessions validate
node src/cli/main.mjs sessions prune --apply

# Environment check: Node, jj, workspace, Docker, session dir, API key (--online validates the key)
node src/cli/main.mjs doctor --provider openai --online

# Live provider (OpenAI-compatible)
JJH_API_KEY=... node src/cli/main.mjs run "Summarize README.md" --provider openai --workspace . --yes
# Live provider (Venice AI; OpenAI-compatible, key is JJH_API_KEY or VENICE_API_KEY;
# default model deepseek-v4-1-flash-1017-uncensored, override with --model or JJH_MODEL)
JJH_API_KEY=... node src/cli/main.mjs run "Summarize README.md" --provider venice --workspace . --yes
# Live provider (Anthropic Messages; JJH_API_KEY or ANTHROPIC_API_KEY)
JJH_API_KEY=... node src/cli/main.mjs run "Summarize README.md" --provider anthropic --workspace . --yes
# Live jj run needs a colocated jj workspace (.jj present). Read-only tools (jj_status,
# jj_diff, jj_log, jj_show, jj_conflict_hunks) auto-approve; process-tier tools (jj_describe,
# jj_checkpoint, jj_undo, process_exec) are denied in an unattended run unless --yes or
# --auto-exec approves the allowlisted call.
JJH_API_KEY=... node src/cli/main.mjs run "Check jj status and summarize what changed" --provider openai --workspace /path/to/jj-workspace --yes --json
npm run smoke                             # mandatory pre-release live smoke (fails closed without a key)

# Record a fixture, replay it (record to a scratch path: fixtures/ is tracked)
node src/cli/main.mjs run "record me" --provider mock --script script.json --record /tmp/x-record.jsonl
node src/cli/main.mjs replay --fixture /tmp/x-record.jsonl --workspace /tmp/ws --yes

# Interactive multi-turn REPL ( /exit to quit; --resume to continue an unsealed session)
JJH_API_KEY=... node src/cli/main.mjs chat --provider openai --workspace . --yes

# Full-screen terminal UI (same options as chat; zero dependencies, raw ANSI)
JJH_API_KEY=... node src/cli/main.mjs tui --provider openai --workspace . --yes
```

### Quick commands

| Task | Command |
|---|---|
| Run tests | `npm test` |
| Import lint | `npm run lint:imports` |
| Offline replay demo | `node src/cli/main.mjs replay --fixture fixtures/week1-hello.jsonl --workspace /tmp/demo --yes --json` |
| Environment check | `node src/cli/main.mjs doctor --provider venice` |
| List tools | `node src/cli/main.mjs tools` |
| One live turn (venice) | `JJH_API_KEY=… node src/cli/main.mjs run "Summarize README.md" --provider venice --workspace . --yes` |
| Interactive REPL | `JJH_API_KEY=… node src/cli/main.mjs chat --provider venice --workspace . --yes` |
| Full-screen TUI | `JJH_API_KEY=… node src/cli/main.mjs tui --provider venice --workspace . --yes` |
| REPL on Venice when `JJH_API_KEY` holds another provider's key | `env -u JJH_API_KEY node src/cli/main.mjs chat --provider venice --workspace .` |
| Validate a session | `node src/cli/main.mjs validate ~/.jjh/sessions/<id>.jsonl` |
| List / prune sessions | `node src/cli/main.mjs sessions list --older-than 30` · `sessions prune --apply` |
| Live smoke (release gate) | `npm run smoke` |
| Build release | `npm run build` |
| Build Go TUI | `npm run tui:build` · `npm run tui:test` |

**API key precedence:** an explicit `apiKey` option wins, then `JJH_API_KEY`, then the provider key (`VENICE_API_KEY`, `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`). `JJH_API_KEY` applies to every provider. If it holds a key for a different provider, e.g. an `sk-` OpenAI key while using `--provider venice`, the provider rejects it with `LLM_AUTH_ERROR: auth failed (401)`. Fix: unset `JJH_API_KEY` for the call (`env -u JJH_API_KEY node src/cli/main.mjs ...`) or export the right key. Run `doctor --provider venice --online` to validate the key against the provider.

### `jjh tui`

A full-screen terminal UI over the same session event stream. `jjh tui` uses the Go Bubble Tea binary in `tui/` when it is built (`npm run tui:build`), and falls back to the built-in zero-dependency JS renderer otherwise; `--tui-engine auto|go|js` selects explicitly.

- Live transcript: your prompt, streaming assistant text, tool calls (`✓` ok, `✗` failed, `⊘` denied) with their `ui.summary`, retries, errors, and token usage in the status row.
- Inline approval bar for gated writes and process calls: `y` once, `a` always (write tier), `p` path, `n` deny.
- Editing keys: Enter send, Left/Right/Home/End, Backspace/Delete, Ctrl+U/K/W; Up/Down history; PgUp/PgDn scroll.
- Ctrl+C aborts the running turn (or exits when idle), Ctrl+D exits. The session is sealed and validated on exit, same as `chat`.
- Commands: `/help`, `/session`, `/clear`, `/exit`.
- Live token streaming comes from the runtime `onStreamDelta` observer; deltas are never written to the session log, so sessions stay deterministic and replayable.

### Go TUI module (`tui/`)

A Bubble Tea v2 frontend lives in `tui/` and requires `charm.land/bubbletea/v2 v2.4.1` (fetched from the Go module proxy; Go 1.26+ is needed to build it).

The Go binary owns the terminal (rendering, key parsing, input editing, history, scroll) and speaks JSON lines to the Node process over a token-authenticated loopback TCP socket (`127.0.0.1`, ephemeral port; works on Linux, macOS and Windows). Node keeps the session log, runtime turns, commands, approvals and sealing, sending view snapshots and receiving `submit`, `approval`, `abort` and `exit` actions. With `--tui-engine auto` (default) the Go binary is used on a real terminal when available; `go` requires it, `js` forces the built-in renderer.

The npm package ships prebuilt binaries for Linux, macOS and Windows (`amd64`/`arm64`) under `tui/bin/`, plus the Go sources under `tui/`. `jjh tui` picks the matching bundled binary on a real terminal; if no binary matches the platform (or in a source checkout before building), it falls back to the JS renderer. Building from source requires Go 1.26+.

```sh
npm run tui:build             # builds tui/jjh-tui for this platform
npm run tui:build:platforms   # cross-compiles linux/darwin amd64/arm64 into tui/bin/
npm run tui:test              # go test ./...
```

## Layout — one codebase, six modules (D5)

```
src/session/   D1 event-sourced JSONL log, versioned derive, replay validator, retention, K2 pairing
src/llm/       D2 LLM seam: normalized streaming deltas + raw JSON arg strings + usage, retry wrapper,
               mock / OpenAI-compatible / Anthropic Messages / Venice / K3 replay-record adapters
src/tools/     D2 Tools seam: schema validation, canonical JSON results, typed errors, frozen schemas,
               builtin tools (fs_read, fs_write, fs_edit, fs_glob, fs_grep, process_exec, jj_status, jj_diff, jj_log, jj_show, jj_conflict_hunks, jj_describe, jj_checkpoint, jj_undo)
src/loop/      D3 minimal Turn/Step loop (307 lines), four hooks only, no feature flags
src/runtime/   composition root + hooks: beforeStep (assembly/injection/compaction/cache checks),
               beforeTool (permission policy), afterTool (truncate/spill/redact/delimit/track mutations),
               beforeStop (continuation/verification/max steps); FS, Process, Docker sandbox, Config/Secrets
src/cli/       D4 headless CLI with --json NDJSON streaming + strict exit codes; `chat` REPL and `tui` full-screen UI over the same event stream (Go Bubble Tea bridge + JS fallback)
tui/           Go Bubble Tea v2 frontend (`jjh-tui`) driven by the Node CLI over a JSON-line protocol
fixtures/      K3 golden fixture (versioned against prompt template; secrets scrubbed at capture)
scripts/       record-fixtures.mjs, smoke.mjs, build-dist.mjs, build-tui-binaries.mjs, examples/
.agents/skills/ project skills auto-indexed into context: Superpowers (25 skills) + Blood v0.0.25 + deterministic-guardrails + dev-disk-hygiene + gated-review-loop + caveman (7 skills) + chonkie + headroom (sources: PROVENANCE.md)
mcp-server/    published read-only MCP explorer (`jj-harness-explorer-mcp`, own package) — see [docs/jjh-mcp-integration.md](docs/jjh-mcp-integration.md)
prompts/       17-step guide prompts used to build this harness
suites/ tests/ example agent-qa journey suites (own config: `agent-qa.config.yaml`; see [docs/agent-qa-workflow.md](docs/agent-qa-workflow.md))
test/          217 node:test cases (`npm test`) covering Week 1–4 acceptance, FIND-1, CLI option parsing, jj integration, TUI (both engines), MCP server, instructions + project-skill injection, redaction, hardening + static import/env gates
```

Import boundaries are enforced by `test/import-boundaries.test.mjs`; only `src/runtime/config.mjs` reads `process.env`.

Harness state stays out of the workspace: by default session logs live under `~/.jjh/sessions/` and the confined child `HOME` is `~/.jjh/home/<workspace-hash>/` (never the host `HOME`, never inside the workspace), so `jj`/`git` status only shows workspace content. On the first `jj` call in a new confined `HOME`, `jj` may print `Per-repo config not found. Generating an empty one` to stderr; this is expected and harmless (see Remaining risks). `~/.jjh/home/` gains one small directory per workspace (tests that spawn processes in temporary repos add a few empty ones per `npm test` run); it is ordinary cache state and safe to `rm -rf ~/.jjh/home` at any time. Oversized tool results spill to `<workspace>/.jjh/spill/` by design (the model reads them back through the confined FS seam); the harness writes a self-ignoring `<workspace>/.jjh/.gitignore` (`*`) on first spill so git and jj status stay clean. `run` validates its own session log before exiting, so `validationOk` is reported for live providers as well as replay.

## MCP explorer and agent-qa scaffolding

- `mcp-server/` is a separate published package, `jj-harness-explorer-mcp` (`io.github.jeromeskiii/jj-harness-explorer`): read-only MCP servers that describe the built-in tool declarations and read `src/` (paths confined to the repo root; nothing is executed). Build with `cd mcp-server && npm ci && npm run build:jjh`. Setup and client config: [`docs/jjh-mcp-integration.md`](docs/jjh-mcp-integration.md); integration test notes: [`docs/jjh-mcp-integration-tests.md`](docs/jjh-mcp-integration-tests.md).
- `agent-qa.config.yaml`, `suites/examples.suite.yaml`, `tests/examples/`, `scripts/examples/` and `agent-qa-knowledge/` are the agent-qa scaffolding (`devDependencies`: `agent-qa`, `@vostride/agent-qa-subscription-auth`). Workflow: [`docs/agent-qa-workflow.md`](docs/agent-qa-workflow.md).

## Release build

Shipped code is BLA-hardened (`bla-agents`, pinned in `devDependencies`). `npm run build`
hardens `src/` into `dist/` (same directory depth, so `../../package.json` and relative
paths still resolve), and `prepack` runs it on every `npm pack` / `npm publish`.
`dist/` is gitignored and is what the published package ships (`bin.jjh` → `./dist/cli/main.mjs`).
The seed lives in `.blarc` so release builds are reproducible.

## Decision coverage

| ID | Implementation | Test |
|---|---|---|
| **D1** event-sourced log | `session/log.mjs` append-only JSONL, header `deriveVersion`, no authoritative `messages[]`; `session/derive.mjs` versioned derive; compaction events carry `postMessages` snapshot + pre/post hashes; replay validator checks every `llm/request` fingerprint, compaction snapshots and seal | `session.test.mjs`; perturbed log and perturbed derive both fail |
| **D1** retention | `session/retention.mjs`: raw streams 7d, tool results 30d, skeleton/snapshots 1y, pinned exempt from body windows capped at 90d. Windows are a validated policy (`resolveRetentionPolicy`), overridable via `JJH_RETENTION_POLICY` (JSON) or `scrub --retention <file>`; invalid or out-of-order windows fail closed | `session.test.mjs`, `retention.test.mjs` |
| **D2** seams | LLM (`llm/`), FS (`runtime/fs-local.mjs`), Process/Sandbox (`runtime/process-local.mjs`, `runtime/sandbox-docker.mjs`), Tools (`tools/`), Config/Secrets (`runtime/config.mjs`); `AbortSignal` threaded; audit events for every seam side effect | `seams.test.mjs` |
| **D3** loop + 4 hooks | `loop/loop.mjs` (307 lines) calls only `beforeStep`, `beforeTool`, `afterTool`, `beforeStop` in `runtime/hooks.mjs` | import-boundaries + e2e |
| **D4** headless CLI | `cli/main.mjs`: `--json` bounded NDJSON event stream, strict exit codes (0 ok, 1 run/validation, 2 usage, 130 aborted), commands `run/chat/tui/replay/validate/scrub/sessions/doctor/tools/smoke` | e2e |
| **D5** modules not packages | single repo, six modules, explicit wiring in `runtime/wire.mjs`, import lint static test | `import-boundaries.test.mjs` |
| **P1** permissions | `runtime/permissions.mjs` policy object: read-only auto-approve; write gates with persistable `allow_tool` / `allow_path` grants; process/network always gate per call with allowlist; grants/approvals logged as events; throwing check = deny + log + typed error | `tools-permissions.test.mjs` |
| **P2** compaction | `runtime/compaction.mjs` subsystem: threshold vs effective context window minus margin, turn-boundary only (overflow forced once), recent turns verbatim, pinned files retained, open tool_use/tool_result pairs never compacted across, running model-written summary, payload snapshot event | e2e compaction + `llm.test.mjs` overflow |
| **S1** containment | FS canonical/realpath containment inside seam, escaping symlinks rejected, glob results re-checked; Process argv arrays only (never shell string), process group kill on timeout, argv[0] allowlist and start-cwd confinement (**not** a sandbox in `--sandbox local`; see [Local process mode is not a sandbox](#local-process-mode-is-not-a-sandbox)); tool results delimited/escaped and never interpolated into system; secret/PII redaction at capture and tool result | `seams.test.mjs`, `tools-permissions.test.mjs` |
| **E1** errors/retry | `llm/retry.mjs`: jittered backoff on 429/5xx/stream-drop-before-tool_use capped attempts; stream drop after tool_use = repair (no naive retry); schema failures get exactly one repair round-trip then typed tool error; auth/context-overflow/abort fatal; retries logged as `llm/retry` | `llm.test.mjs` |
| **K1** KV cache | System prompt frozen in one `system` event; deterministic sorted tool schemas frozen in registry; state appended as `context/delta`; `cache/series` records prefix hash + explicit breakpoints; Anthropic adapter wires those breakpoints as `cache_control`; per-request `cache/usage` logs cache hit rate | `llm.test.mjs` |
| **K2** crash-safe pairing | `session/repair.mjs` synthesizes + logs aborted `tool_result` on resume; real `SIGKILL` mid-tool test resumes cleanly | `session.test.mjs`, `loop.e2e.test.mjs` |
| **K3** record/replay | `llm/fixture.mjs` replay adapter verifies request/payload hash and prompt-template version; recovers deterministic fixtures; secrets/PII scrubbed at capture; `scripts/smoke.mjs` + `jjh smoke` live gate | `llm.test.mjs`, `loop.e2e.test.mjs` |

## Milestones (all demoable in CI)

- **Week 1** — session log + derive versioning + replay validator + loop + LLM/replay seam + `--json` CLI. Recorded session replays deterministically; validator fails on perturbation.
- **Week 2** — FS + Process seams with containment, first three tools (`fs_read`, `fs_write`, `fs_glob`), `beforeTool` permission policy. Agent edits files; every side effect in log.
- **Week 3** — compaction with payload snapshots, error taxonomy, crash-safe pairing. Process killed mid-tool; session resumes cleanly.
- **Week 4** — Docker sandbox behind Process seam (`DockerProcess`, verified against both a shim and a real `node:24-alpine` container in CI), Config/Secrets seam, cache-hit logging. Same harness local and sandboxed with zero tool changes.

## Jujutsu (jj) integration

Built for jj repositories specifically:

- `jj_status` (read-only, auto-approved), `jj_diff` (read-only, auto-approved), `jj_log` (read-only, auto-approved), `jj_show` (read-only, auto-approved: one revision's description and diff), `jj_conflict_hunks` (read-only, auto-approved: parses a conflicted workspace file's jj markers — diff, snapshot or git style — into structured hunks with sections `side`/`base`/`diff` and labels; use `jj_status` to find conflicted paths and `fs_edit` to resolve), `jj_describe` (`jj describe --message=<msg> [-r=<revset>]`, process tier — gated per call; the revset must resolve to exactly one revision, and `jj_undo` can restore it), `jj_checkpoint` (`jj new -m <msg>`, process tier — always gated), `jj_undo` (`jj op restore <opId>` / `jj undo`, process tier — always gated).
- `jj_log` and `jj_show` accept `ignoreWorkingCopy: true` (`--ignore-working-copy`): no working-copy snapshot and no snapshot churn, at the price of a possibly stale `@`. `jj_status` and `jj_diff` deliberately do not offer it because they must see current edits.
- `jj` binary resolution: `--jj-bin` → `JJH_JJ_BIN` → `jj` on `PATH`. An explicit `--jj-bin` / `JJH_JJ_BIN` path that does not exist is a usage error (exit 2), never a silent fallback to `PATH`; a bare name is looked up on `PATH`. `jjh doctor` reports the resolved binary and its version.
- Pre-mutation op-log snapshots & rollback: pass `--jj-snapshot` to record the pre-mutation `jj` operation ID (`jj/snapshot`), or `--rollback-on-verify-fail` with `--verify-argv` to automatically `jj op restore` (`jj/rollback`) if verification exhausts its budget or the run aborts.
- **Per-mutation checkpoints** (`--jj-snapshot` or `--rollback-on-verify-fail`): before every allowed mutating tool call (`fs_write`, `fs_edit`, `process_exec`, `jj_checkpoint`; not `jj_undo`) the harness records the jj op ID as a `jj/checkpoint` event. The first one of a turn is also the whole-turn baseline (`jj/snapshot`). The pending-checkpoint stack is derived from the session log, so it survives `--resume`; a passing verification clears it.
- `jj_undo` with no arguments (or `target: "last_mutation"`) restores the checkpoint taken before the most recent mutation, undoing just that edit, and reports which tool call it undid. It falls back to plain `jj undo` only when no checkpoint exists; `target: "last_mutation"` with none recorded fails instead. `opId` restores a specific operation. An `opId` that is not a recorded checkpoint does not update the pending stack.
- `--rollback-scope turn|mutation` (with `--rollback-on-verify-fail`): `turn` (default) restores the turn baseline when verification exhausts its budget. `mutation` walks back newest-first, restoring one checkpoint at a time and re-running `--verify-argv` (`verify/result` with `phase: "rollback_probe"`) until a state verifies, so edits before the bad one are kept. Edits made after the bad one are lost with it. Cost: up to one extra verification run per checkpoint. If nothing verifies it ends at the turn baseline, which is not re-verified. Abort and max-steps rollbacks always restore the turn baseline.
- `jj_status` returns structured conflict state next to the raw status text: `hasConflicts` (`null` if the check failed, never silently clean), `conflicts[{path, description}]` for the working copy, and `conflictedRevisions[{changeId, description}]` for mutable revisions.
- All jj commands go through the confined Process seam (argv arrays, allowlist, workspace-contained cwd, audit events). Build the included `Dockerfile` (`docker build -t jj-harness-sandbox .`) to run `jj_*` tools inside `--sandbox docker --docker-image jj-harness-sandbox`. The image is Debian `node:24-trixie-slim` with jj 0.48.0, Clang, and Blood (`BLOOD_VERSION=0.0.25`, installed under `/opt/blood`; `install.sh` is pinned to commit `427981f4d5a53da52eaa1f70b75170bd23c2de46` and verified by SHA-256), so `blood check`/`blood test` also run in the sandbox with zero tool changes (`TMPDIR` points at the confined `HOME` because `/tmp` stays `noexec` and Blood's test runner executes a compiled binary). The container's `HOME` is the same confined host `HOME` as local runs, bind-mounted at `/home/jjh`, so jj's per-repo config stays out of the worktree (with `HOME=/workspace` jj tracked `.config/jj/repos/...` as working-copy changes) and the first-run note appears once per repo, not on every call.
- Integration tests initialize temporary jj repos (locally and inside Docker), exercise status/diff/log/checkpoint/undo and automatic rollback, and assert replay validation passes.

## Local process mode is not a sandbox

`--sandbox local` (the default) is an **argv[0] allowlist plus per-call approval**, nothing more.

- `isCommandAllowed` checks only `argv[0]`. The default allowlist includes `node`, `git`, `jj`, `blood` and `blood-dev`. Arguments are not inspected.
- An allowlisted binary can do anything the user can do: `node -e "..."`, `git -c core.sshCommand=... `, `jj util exec` and similar can use the network, write to absolute paths and read secrets.
- cwd confinement controls only where the process **starts**. It does not restrict what the process touches afterwards. Filesystem containment applies to the FS seam (`fs_*` tools), not to child processes.
- Every `process`/`network` call is gated and logged (`permission/approval`, `permission/decision`, including `argv`), unless you pass `--yes` or `--auto-exec`, which auto-approve allowlisted calls. Treat those flags as running the agent with your full user privileges.
- `fs_write`/`fs_edit` grants (`allow_path`, `allow_once`) are enforced twice: lexically and through symlinks at decision time, then again by the FS seam on the opened file descriptor (`FS_SCOPE_VIOLATION`). That covers the `fs_*` tools only, not child processes.
- Only `--sandbox docker` provides filesystem and network containment for child processes. Use it for untrusted prompts, models or repositories.

## Options worth knowing

`run` / `chat` / `tui` / `replay`: `--workspace <dir>`, `--provider mock|replay|openai|anthropic|venice`, `--fixture <file>`, `--script <json>`, `--session <file>`, `--resume <file>`, `--record <file>`, `--yes` / `--auto-write` / `--auto-exec`, `--sandbox local|docker`, `--docker-image <img>`, `--exec-allowlist a,b,c` (adds to the defaults: `jj`, `git`, `node`, `rg`, `ls`, `cat`, `blood`, `blood-dev`), `--pin <file>` (repeatable), `--pinned`, `--instructions <file|none>` (repo instruction file injected as `<repo_instructions>`; default `AGENTS.md`, `JJH_INSTRUCTIONS` overrides), `--skills <glob|none>` (project skill index — name, description, path from each `SKILL.md` frontmatter — injected once after instructions as `<repo_instructions>`; the model reads a matching `SKILL.md` on demand; default `.agents/skills/*/SKILL.md`, `JJH_SKILLS` overrides), `--base-url <url>` (LLM endpoint override; `JJH_BASE_URL`), `--headroom-url <url>` (optional Headroom proxy; `JJH_HEADROOM_URL`; non-`/v1` URLs get `/v1` appended except for Anthropic), `--context-window`, `--compaction-margin`, `--recent-turns`, `--tool-result-max-bytes`, `--max-steps`, `--verify-argv '<json array>'`, `--jj-snapshot`, `--rollback-on-verify-fail`, `--rollback-scope turn|mutation`, `--goal <text>`, `--json`. Anthropic requests send explicit `cache_control` breakpoints on the frozen system prefix and last tool (`CACHE_BREAKPOINTS`, 1h TTL) and round-trip thinking/tool_use blocks via `providerContent`. `chat` keeps one unsealed session across turns and seals on `/exit`, `/quit`, or EOF; `tui` does the same and seals on `/exit`, Ctrl+C (idle), Ctrl+D, or EOF.

`run` and `chat` require an explicit `--provider` (use `--provider mock` for an offline stub), unknown options are a usage error (exit 2), and `openai`/`anthropic`/`venice` without an API key exit 2 before any session file is created or request is sent. `venice` reuses the OpenAI-compatible adapter against `https://api.venice.ai/api/v1` (`VENICE_BASE_URL` or `--base-url` to override) and redacts `VENICE_INFERENCE_KEY_`/`VENICE_ADMIN_KEY_` keys from logs and errors.

#### Skill gateway (opt-in)

`--skill-policy <json>` turns on deterministic skill routing: the model only sees the tools that the
current objective unlocks, and every call is authorized again immediately before dispatch.
`--risk <low|medium|high|critical>` is the task risk and has **no default** — `--skill-policy` without
it exits 2 with `RISK_REQUIRED`. A ready-to-copy policy lives at
[`docs/skill-gateway.example.json`](docs/skill-gateway.example.json):

```sh
node src/cli/main.mjs run "describe the last change" \
  --provider openai --skill-policy docs/skill-gateway.example.json --risk medium \
  --workspace . --yes --json
```

Policy shape (`src/runtime/skill-gateway.mjs`): `tools[]` needs one entry per built-in tool
(`baseline: true` tools are always exposed; every other tool must be owned by exactly one skill);
`skills[]` lists the tools each skill owns, its explicit `triggers` (every inflection is spelled out —
there is no stemming), optional `capabilities`/`tags`, and a `minRisk`/`maxRisk` interval. Per-tool
knobs: `minRisk`/`maxRisk`, `requiresConfirmation` (trusted `--yes` state only, never a model
argument) and `requireStringArgs`.

A malformed policy never silently disables the gateway: an empty `--skill-policy` value, a policy file
whose JSON is `null`, a policy with the wrong field types (a string where a list or boolean belongs), a
policy with an unknown or misspelled key (which would otherwise silently drop a confirmation
requirement, a risk floor, or an argument check), a policy that sets a key the runtime never honors
(`promptTemplate`, `argumentValidator`), or a policy that does not cover every tool are all usage
errors — exit 2 with `SKILL_POLICY_INVALID` or `SKILL_POLICY_INCOMPLETE`. A tool the objective did
not unlock is denied before it runs and logged as a `permission/decision` with
`reason: skill_gateway`. Without `--skill-policy` the runtime is unchanged: every tool stays exposed
and only the P1 permission policy applies.

#### Breaking changes and migration

Misconfiguration that used to be ignored now exits 2 (usage) instead of running with defaults:

| Before | Now | Migrate |
|---|---|---|
| `run`/`chat` without `--provider` ran the mock and printed `ok` | exit 2 | add `--provider mock` |
| Unknown or mistyped options (any command) were dropped | exit 2 `unknown option` | fix or remove the flag |
| `anthropic` had a guessed default model (`claude-sonnet-5-5`, never verified) | exit 2 `MODEL_REQUIRED`, no session file | pass `--model` or set `JJH_MODEL` (`openai` still defaults to `gpt-4o-mini`) |
| `openai`/`anthropic` without a key sent `Bearer null`, exit 1 | exit 2 `API_KEY_REQUIRED`, no session file | set `JJH_API_KEY`/`OPENAI_API_KEY`/`ANTHROPIC_API_KEY` or `--api-key`; keyless OpenAI-compatible servers (Ollama, vLLM, llama.cpp via `--base-url`) need any dummy key |
| A value option with no value (`--max-steps --yes`, trailing `--api-key`) became `1`/`true` | exit 2 `--name requires a value` | pass a value |
| Empty `--verify-argv`, `--exec-allowlist` or `--script` was treated as unset (verification skipped, default allowlist) | exit 2 `requires a non-empty value` | guard empty shell variables before passing them |
| `--verify-argv` such as `null`, `[]` or `0` was ignored | exit 2 | pass a JSON array of non-empty strings or a plain command |
| Flag-shaped single-dash or typographic-dash arguments (`-api-key sk-...`, `-y`, `—yes`) were sent to the model as prompt text | exit 2 `unexpected argument` | use `--name`; put `--` before a one-word prompt shaped like a flag. Prompts such as `"- list files"` or `"-5 is negative"` are still accepted |
| A bare `--pin` crashed or `--grant` was silently ignored (`--grant` was never read by the CLI) | exit 2 `--pin requires a value` / `unknown option --grant` | pass a path to `--pin`; drop `--grant` (grants are session events, not a CLI flag) |

Error text (stderr and `--json` `error` records) is now passed through the session redactor, so upstream bodies that echo credentials appear as `[REDACTED:...]`. Callers that branch on exit `1` for a missing key or provider should also handle exit `2`.

### Required checks for headless callers

Use repeatable `--require-tool <name>` on `run` or `replay` when completion depends on a particular tool. For example, add `--require-tool jj_status --json` to the live status example. The last result for each named tool **in that invocation** must succeed. A missing, denied, errored, timed-out, or nonzero command result makes the run fail with exit 1; incidental tool errors behave as before. A failed attempt followed by a successful retry is accepted. This checks tool execution, not the correctness of the model's summary.

The final NDJSON record includes `requiredChecks` (each with `name`, `status`, and `exitCode`), plus `verification` and `rollback`. A successful rollback does not turn failed verification into a successful run. CI installs the npm tarball on Linux and macOS and proves that the verifier sees a broken edit, the CLI exits 1, the original file is restored byte-for-byte, and the session validates. The live provider smoke remains a separate, credentialed manual release check.

Default approval in non-interactive mode is **deny** (P1 failure default). `replay` defaults to `--yes` so recorded sessions can be replayed unattended; approvals are still logged per call as events.

## Git and PR workflow

Owner Git/PR checklist (preflight, branch-first commits, PR body standards, CI/protection verification, cleanup, merge, restore, status report): [`docs/git-pr-workflow.md`](docs/git-pr-workflow.md). Short standing rules for agents: [`AGENTS.md`](AGENTS.md).

The frozen runtime system prompt (`src/runtime/prompts.mjs`) is intentionally unchanged — K1/K3 fixtures are versioned against that template. Workflow guidance lives in docs and `AGENTS.md` only.

## Validation (2026-12-18)

Remediation write-up (cleanup inventory + kept evidence): [`docs/remediation-report.md`](docs/remediation-report.md).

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
| Recovery experiment | [`docs/recovery-experiment.md`](docs/recovery-experiment.md) | **Pass** — per-mutation rollback retained the good edit (1 vs 0); 4 verifier calls vs 1; external side effect survived in both scopes |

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

## Remaining risks

- **Low — jj workspace prerequisites.** Live jj demos need a colocated jj workspace (`.jj` present), not a plain git clone. Automatically initializing a repository would mutate the workspace, so it is not done implicitly. Follow-up: use the demo setup above; if `jj` is not on `PATH`, pass `--jj-bin` or set `JJH_JJ_BIN`.
- **Low — benign `jj` stderr on first run.** The first `jj` call in a new confined `HOME` prints `Per-repo config not found. Generating an empty one` to stderr. This is expected: the harness deliberately never reads the host `~/.config/jj`, so `jj` generates an empty per-repo config. Observed as benign in live runs; not reproduced with `jj` 0.48.0 by creating a repo under one `HOME` and running `jj status` under another, so it may depend on the `jj` version or repo origin. Follow-up: do not treat it as a failure, and do not suppress stderr, which would also hide real `jj` errors.
- **Low — unattended approvals.** Non-TTY runs deny writes and process/network calls without `--yes`, `--auto-write`, or `--auto-exec`. This fail-closed default is intentional. Follow-up: explicitly select only the approvals needed by each unattended run.
- **Medium — test environment constraints.** Restricted sandboxes can cause `jj git init` to fail with `EPERM`; the suite cannot grant itself filesystem access. Follow-up: rerun with suitable permissions. Real Docker tests also run locally when Docker and their respective images are available; otherwise they are skipped. `JJH_DOCKER_TEST=1` forces the basic container test, while `JJH_DOCKER_JJ_IMAGE` selects and enables the jj container test.
- **High — sensitive local data.** `.env.local`, API keys, live session logs and scrubbed outputs may contain secrets or prompt text. Ignore rules and capture-time fixture scrubbing cannot guarantee that data is safe to publish. Follow-up: keep these files out of Git and review any shared output manually.
- **Low — fixture freshness.** Replay fixtures pin the builtin tool schema fingerprint (`toolsHash`) and fail closed with `FIXTURE_DERIVATION_MISMATCH` after schema changes. This protects replay integrity. Follow-up: re-record affected fixtures when tool schemas change.
- **Medium — deferred surfaces and retention enforcement.** Web/SDK surfaces (D4/D5) are not implemented; they are outside the current CLI scope. Retention windows are now configurable and validated (`JJH_RETENTION_POLICY`, `scrub --retention`), but the runtime never applies them on its own. Enforcement is opt-in and explicit: `scrub` for one log, `sessions prune --apply` for a whole session directory (dry run by default; sealed sessions only unless `--include-unsealed`). Pruning is destructive: scrubbed bodies cannot be replay-verified afterwards, so the header is stamped `retentionScrubbedAt` and `sessions validate` then checks structure only. Follow-up: a hosted service must set its policy and run `sessions prune --apply` on its own schedule before any hosted deployment.

## Notes / open items (from the guide)

- Surfaces today: headless CLI (`run`), the `chat` REPL, and the `tui` full-screen UI, all over the same event stream (D4/D5); Web/SDK later.
- Docker path is implemented behind the Process seam and verified against both a shim and a real `node:24-alpine` container (`JJH_DOCKER_TEST=1`).
- Retention defaults are the hosted D1 values (7d / 30d / 1y, pin cap 90d). Override with `JJH_RETENTION_POLICY='{"toolResultDays":14}'` or `scrub --retention policy.json` / `sessions prune --retention policy.json`. Keys: `rawStreamDays`, `toolResultDays`, `skeletonDays`, `pinDays` (pin ≤ 90). An invalid env policy fails every command that loads `Config` (run, chat, replay, smoke, scrub and sessions prune without `--retention`), by design. `tools` and `validate` do not load it.
- Week 4 smoke is mandatory before release: `npm run smoke` (requires `JJH_API_KEY` or `OPENAI_API_KEY`, optional `JJH_BASE_URL` / `JJH_MODEL`).
