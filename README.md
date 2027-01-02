<p align="center">
  <img src="assets/logo.svg" alt="jj-harness" width="280" />
</p>

<h1 align="center">jj-harness (<code>jjh</code>)</h1>

<p align="center">
  A confined coding-agent harness implementing <code>TheHarnesGuide.md</code> for <strong>Jujutsu (jj)</strong> workspaces.<br />
  Zero runtime dependencies, Node 24 ESM, headless CLI first.
</p>

Requires Node 24+ and the `jj` binary. Install `jj` on macOS with `brew install jj` (other platforms: https://github.com/jj-vcs/jj#installation). Then put `jj` on `PATH` or set `JJH_JJ_BIN` / `--jj-bin`. Live `jj status` needs a colocated jj workspace (`.jj` present).

## Quickstart

```sh
npm test                                  # full suite: all milestones + invariants + Docker sandbox

# Set your default provider once (~/.jjh/config.json; never stores API keys)
node src/cli/main.mjs config set provider venice

# Claude-style zero-verb usage (once a default provider or JJH_PROVIDER is set)
node src/cli/main.mjs                                     # open interactive TUI
node src/cli/main.mjs "Summarize README.md"               # open TUI with an initial prompt
node src/cli/main.mjs -p "Summarize README.md"            # headless one-shot print & exit
jj diff | node src/cli/main.mjs -p "Review this diff"     # pipe stdin into headless prompt
node src/cli/main.mjs -c                                  # continue latest session in this workspace
node src/cli/main.mjs -c -p "Now add tests"               # headless continuation (auto-forks sealed logs)
node src/cli/main.mjs -r                                  # interactive session picker (in a TTY; auto-forks sealed logs)
node src/cli/main.mjs -r <id-prefix> --fork-session       # branch from any historical session
node src/cli/main.mjs -p "Status" --output-format json    # single JSON object (vs --json / stream-json)
node src/cli/main.mjs -p "Plan refactor" --permission-mode plan   # read-only mode (default|acceptEdits|plan|bypass)
node src/cli/main.mjs -p "What is wrong in this screenshot?" --image ./shot.png
node src/cli/main.mjs -p "Check repo" --allowed-tools fs_read,jj_status --disallowed-tools process_exec
node src/cli/main.mjs -h                                  # concise core help (-h --all for every flag; <cmd> -h per subcommand)
eval "$(node src/cli/main.mjs completion zsh)"            # shell completions: zsh | bash | fish

# Deterministic offline replay of the recorded Week-1/2 session (writes hello.txt)
node src/cli/main.mjs replay --fixture fixtures/week1-hello.jsonl --workspace /tmp/demo --yes --json

# Inspect / validate / scrub session logs (not LLM fixtures under fixtures/)
node src/cli/main.mjs validate ~/.jjh/sessions/<session-id>.jsonl
node src/cli/main.mjs scrub ~/.jjh/sessions/<session-id>.jsonl --now 2027-12-18T00:00:00Z --out scrubbed.jsonl

# Manage everything under ~/.jjh/sessions/ (list defaults to 20 newest; --limit 0 shows all; prune is a dry run until --apply)
node src/cli/main.mjs sessions list --older-than 30 --limit 20
node src/cli/main.mjs sessions inspect <session-id>
node src/cli/main.mjs sessions validate
node src/cli/main.mjs sessions prune --apply

# Environment check: Node, jj, workspace, Docker, session dir, API key (--online validates the key)
node src/cli/main.mjs doctor --provider openai --online

# Live provider (OpenAI-compatible)
JJH_API_KEY=... node src/cli/main.mjs run "Summarize README.md" --provider openai --workspace . --yes
# Live provider (Venice AI; OpenAI-compatible, key is VENICE_API_KEY or JJH_API_KEY;
# default model deepseek-v4-1-flash-1017-uncensored, override with --model or JJH_MODEL)
VENICE_API_KEY=... node src/cli/main.mjs run "Summarize README.md" --provider venice --workspace . --yes
# Live provider (Anthropic Messages; ANTHROPIC_API_KEY or JJH_API_KEY)
ANTHROPIC_API_KEY=... node src/cli/main.mjs run "Summarize README.md" --provider anthropic --workspace . --yes
# Live jj run needs a colocated jj workspace (.jj present). Read-only tools (jj_status,
# jj_diff, jj_log, jj_show, jj_conflict_hunks) auto-approve; process-tier tools (jj_describe,
# jj_checkpoint, jj_undo, process_exec) are denied in an unattended run unless --yes or
# --auto-exec approves the allowlisted call.
JJH_API_KEY=... node src/cli/main.mjs run "Check jj status and summarize what changed" --provider openai --workspace /path/to/jj-workspace --yes --json
npm run smoke                             # mandatory pre-release live smoke (fails closed without a key)
node src/cli/main.mjs smoke --provider venice --json   # same gate against Venice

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
| Full-screen TUI | `VENICE_API_KEY=… node src/cli/main.mjs tui --provider venice --workspace . --yes` |
| Validate a session | `node src/cli/main.mjs validate ~/.jjh/sessions/<id>.jsonl` |
| List / prune sessions | `node src/cli/main.mjs sessions list --older-than 30` · `sessions prune --apply` |
| Live smoke (release gate) | `npm run smoke` |
| Build release | `npm run build` |
| Theme list / demo | `node src/cli/main.mjs theme list` · `node src/cli/main.mjs demo --theme phoenix` |

**API key precedence:** an explicit `--api-key` wins, then the provider-specific env var (`VENICE_API_KEY`, `ANTHROPIC_API_KEY`, or `OPENAI_API_KEY`), then the generic `JJH_API_KEY` fallback. You can keep multiple provider keys exported at once and switch `--provider` freely without `JJH_API_KEY` shadowing them. Run `jjh doctor --provider venice` (add `--online` to validate) to see which env var supplied the key.

### CLI themes

`jjh theme` and `jjh demo` share one component library. Components only name semantic tokens (`bg`, `accent`, `cmd`, …). Each token stores truecolor, ansi256, and ansi16 so the same screen degrades from 24-bit to 16-color to plain text.

Two themes ship in `themes/`:

- **nexora** — dark navy / neon dashboard, rounded terminal cards, commit-graph timeline
- **phoenix** — warm charcoal surfaces, amber focus and labeled sample metrics

Preview the current theme in your terminal with `jjh theme preview`. Use `jjh tui --theme phoenix` for an interactive session.

```sh
node src/cli/main.mjs theme list
node src/cli/main.mjs theme set phoenix          # writes ~/.jjh/theme.toml
node src/cli/main.mjs theme preview nexora
node src/cli/main.mjs demo --theme phoenix
CLI_THEME=auto CLI_THEME_ALT=1 node src/cli/main.mjs demo
node src/cli/main.mjs theme export alacritty nexora
```

Override priority: `--theme` > `CLI_THEME` > `theme.toml` > `nexora`. `auto` selects nexora unless `CLI_THEME_ALT=1`. Drop a third `*.toml` that fills the token schema into `~/.jjh/themes/`. Details: [docs/cli-design-system.md](docs/cli-design-system.md). Body-text contrast is checked by `npm run check:contrast` (also part of `npm test`).

### `jjh tui`

A built-in, zero-dependency full-screen terminal UI (raw ANSI on the alternate screen) over the same session event stream.

- Live transcript: your prompt, streaming assistant text, collapsible reasoning/thinking blocks (`Ctrl+R` / `/thinking`), word-wrapped prose with fenced code blocks, tool calls (`✓` ok, `✗` failed, `⊘` denied) with their `ui.summary`, collapsible tool output (`Ctrl+O` / `/expand`), retries, errors, and scroll indicator in the status row.
- **Informed approvals**: the approval panel shows the actual change before you answer — colored diff lines (`-` old / `+` new) for `fs_edit`/`fs_write`, the full argv plus cwd/timeout for process calls, and formatted arguments for MCP process-tier calls. `y` once, `a` always (write tier), `p` path, `n` deny. The `chat` REPL prints the same preview lines.
- **Autocomplete**: type `/` for a fuzzy command palette and `@` for a fuzzy workspace file picker (skips `.git`, `.jj`, `node_modules`, `.jjh`, build dirs). Up/Down selects, Tab accepts, Esc dismisses.
- **Context & cost meter**: the status row shows `ctx N%` of the context window (from the latest provider usage) plus session input/output tokens and an estimated `$` cost for known models (gpt-4o/gpt-4.1/Claude families).
- **Queued steering**: press Enter while a turn is streaming to queue the next prompt; it runs automatically when the turn settles. A `↳ queued:` row shows what is waiting. `Ctrl+C` aborts the turn and clears the queue.
- **Session checklist (`todo_write`)**: multi-step plans written with `todo_write` persist in the event-sourced session log (`todo/update`, carried across `--resume` and `-c`/`--fork-session`) and render as a live pinned checklist panel (`☑ plan`) above the composer. Automatically collapses to a 1-line summary when an approval/autocomplete popup opens or terminal height is tight; press `Ctrl+T` to toggle or run `/todos [clear|toggle]`.
- Editing keys: Enter send/queue, Shift+Enter / Alt+Enter / `\`+Enter newline (multiline composer), bracketed paste, Left/Right/Home/End, Backspace/Delete, Ctrl+U/K/W; Up/Down completion / composer lines / history; PgUp/PgDn & mouse wheel scroll; Ctrl+O toggle tool output; Ctrl+R toggle thinking; Ctrl+T toggle checklist.
- Ctrl+C aborts the running turn (or exits when idle), Ctrl+D exits. The session is sealed and validated on exit, same as `chat`.
- Commands: `/help`, `/attach <file>`, `/remember [-g] <fact>`, `/memory`, `/todos [clear|toggle]`, `/status`, `/diff`, `/undo`, `/land [bookmark] [--remote <r>] [-m <msg>] [--dry-run]`, `/commands`, `/model [id]`, `/compact`, `/expand`, `/thinking [on|off]`, `/mcp`, `/session`, `/clear`, `/exit` (plus any custom `.jjh/commands/*.md` or `~/.jjh/commands/*.md`).
- **Image input**: `--image <file>` (repeatable), `/attach <file>`, or paste/drop a lone png/jpeg/webp/gif path. Attachments are stored on `user/input` and sent as multimodal content. Use a vision-capable model; Venice reports `supportsVision` on models such as the default `deepseek-v4-1-flash-1017-uncensored` and `qwen3-vl-235b-a22b`. A text-only model fails with a clear image-input error.
- **Cross-session memory**: plain Markdown files — global `~/.jjh/memory.md` and project `<workspace>/.jjh/memory.md` (auto-ignored by `.jjh/.gitignore`) — injected once per session as frozen `<memory>` blocks (preserved across compaction and deterministic in replay, capped at 8 KB per file with a truncation note). Append dated facts via `/remember [-g|--global] <fact>` in `tui`/`chat` or `jjh memory add "<fact>" [--global]`; inspect and prune with `jjh memory list|prune|path`. Override or disable with `--memory <file|none>` or `JJH_MEMORY=off`.
- Live token streaming comes from the runtime `onStreamDelta` observer; deltas are never written to the session log, so sessions stay deterministic and replayable.

## Layout — one codebase, six modules (D5)

```
src/session/   D1 event-sourced JSONL log, versioned derive, replay validator, retention, K2 pairing
src/llm/       D2 LLM seam: normalized streaming deltas + raw JSON arg strings + usage, retry wrapper
               (`fallback.mjs`: ordered model chain, switches on a model-specific failure),
               mock / OpenAI-compatible / Anthropic Messages / Venice / K3 replay-record adapters
src/tools/     D2 Tools seam: schema validation, canonical JSON results, typed errors, frozen schemas,
               builtin tools (fs_read, fs_write, fs_edit, fs_glob, fs_grep, process_exec, task, todo_write, jj_status, jj_diff, jj_log, jj_show, jj_conflict_hunks, jj_describe, jj_checkpoint, jj_undo, jj_bookmark, jj_squash, jj_rebase, jj_git_push)
src/loop/      D3 minimal Turn/Step loop + `tool-batch.mjs` (bounded parallel tool batches,
               source-ordered gates/results, per-file serialization, sequential override), four hooks only, no feature flags
src/runtime/   composition root + hooks: beforeStep (assembly/injection/compaction/cache checks; structured
               summary prompts + cumulative file tracking in `compaction-format.mjs`),
               beforeTool (permission policy), afterTool (truncate/spill/redact/delimit/track mutations),
               beforeStop (continuation/verification/max steps); FS, Process, Docker sandbox, Config/Secrets
src/cli/       D4 headless CLI with --json NDJSON streaming + strict exit codes; `chat` REPL and `tui` full-screen UI over the same event stream
src/cli/ui/    Themeable CLI design system (tokens, components, demo). Themes live in themes/*.toml
themes/        Bundled nexora + phoenix token files. A third theme is one new file that fills the schema
fixtures/      K3 golden fixture (versioned against prompt template; secrets scrubbed at capture)
scripts/       record-fixtures.mjs, smoke.mjs, build-dist.mjs, examples/
.agents/skills/ project skills auto-indexed into context: Superpowers (25 skills) + Blood v0.0.25 + deterministic-guardrails + dev-disk-hygiene + gated-review-loop + caveman (7 skills) + chonkie + headroom (sources: PROVENANCE.md)
mcp-server/    published read-only MCP explorer (`jj-harness-explorer-mcp`, own package) — see [docs/jjh-mcp-integration.md](docs/jjh-mcp-integration.md)
prompts/       17-step guide prompts used to build this harness
suites/ tests/ example agent-qa journey suites (own config: `agent-qa.config.yaml`; see [docs/agent-qa-workflow.md](docs/agent-qa-workflow.md))
test/          node:test suite (`npm test`) covering Week 1–4 acceptance, FIND-1, CLI option parsing, jj integration, TUI, MCP server, instructions + project-skill injection, redaction, hardening + static import/env gates
```

Import boundaries are enforced by `test/import-boundaries.test.mjs`; only `src/runtime/config.mjs` reads `process.env`.

Harness state stays out of the workspace: by default session logs live under `~/.jjh/sessions/` and the confined child `HOME` is `~/.jjh/home/<workspace-hash>/` (never the host `HOME`, never inside the workspace), so `jj`/`git` status only shows workspace content. On the first `jj` call in a new confined `HOME`, `jj` may print `Per-repo config not found. Generating an empty one` to stderr; this is expected and harmless (see Remaining risks). `~/.jjh/home/` gains one small directory per workspace (tests that spawn processes in temporary repos add a few empty ones per `npm test` run); it is ordinary cache state and safe to `rm -rf ~/.jjh/home` at any time. Oversized tool results spill to `<workspace>/.jjh/spill/` by design (the model reads them back through the confined FS seam); the harness writes a self-ignoring `<workspace>/.jjh/.gitignore` (`*`) on first spill so git and jj status stay clean. `run` validates its own session log before exiting, so `validationOk` is reported for live providers as well as replay.

## Custom slash commands & lifecycle hooks

Extend `jjh` per project (or globally in `~/.jjh/`) without modifying source code:

- **Custom slash commands (`.jjh/commands/*.md` & `~/.jjh/commands/*.md`)**:
  - Drop Markdown prompt templates in `<workspace>/.jjh/commands/` (project overrides global `~/.jjh/commands/`). One-level namespaces like `.jjh/commands/pr/review.md` register as `/pr:review`.
  - Optional YAML frontmatter sets `description` and `argument-hint`. Templates expand `$ARGUMENTS` and positional `$1`..`$9` (or append trailing arguments automatically if no placeholders are present).
  - Appear live in the `jjh tui` `/` autocomplete palette, work in `jjh chat` and headless `jjh -p "/cmd args"`, and can be inspected via `/commands` or `jjh doctor`.
- **Lifecycle hooks (`.jjh/hooks.json` or `hooks` in `~/.jjh/config.json`)**:
  - Supports `pre-tool`, `post-tool`, and `on-stop` events with optional `tools` and `paths` glob filters, per-token `{tool}`/`{path}`/`{event}`/`{stopReason}`/`{workspace}`/`{sessionId}` expansion, and `JJH_HOOK_*` metadata env vars.
  - **Confined & argv-only**: hooks take an `argv` array (never a shell), run with `childEnv` (no LLM API keys, confined `HOME`), enforce timeouts, redact output, and record replay-safe `hook/run` events.
  - `pre-tool` hooks block by default (`blocking: true`) on non-zero exit (`HOOK_BLOCKED`); `post-tool` hooks run formatters/linters and can feed output back (`injectOutput: true`); `on-stop` hooks can run notifications or gate completion (`blocking: true`).
  - Disable all user hooks at any time with `--no-hooks` or `JJH_HOOKS=off` (and hooks are disabled inside ephemeral subagents).
  - Project hooks need your approval first; see [Project trust](#project-trust).

## Project trust

`.jjh/hooks.json` and `.jjh/mcp.json` arrive with a cloned repository and start programs on your computer, so `jjh` ignores each file until you trust it. The same applies to a check script it would detect and run after edits.

- **In a terminal**, `jjh` lists the commands and asks before it starts. The default answer is no. A list longer than the screen is shown one page at a time, and the question comes after the last page. Your approval is saved in `trust.json` beside your user config (`~/.jjh/trust.json`) for that directory and that exact file content, so a changed file asks again. With `--config none`, approval lasts for one run.
- **Without a terminal** (pipes, CI), the files are skipped with a note on stderr. Pass `--trust-project` to use them for that run. `--yes` and `--permission-mode bypass` do not grant trust.
- To revoke trust, delete the directory's entry from `trust.json`. `jjh doctor` lists the files that are being ignored.
- `task` subagents do not start project MCP servers, trusted or not.
- A skipped `pre-tool` hook does not block anything and the run still exits 0. If CI depends on a guard hook, pass `--trust-project`.
- **Limits:** approval covers the two files, not the scripts they call. If a trusted hook runs `scripts/check.mjs`, later changes to that script do not ask again. Hooks and servers in your own user config are always used. The automatic check is covered too (next point).
- **Automatic check after edits.** A detected `typecheck` or `check` script, or the project's own TypeScript compiler, needs the same approval.
  - For a script, approval covers the script, its `pre`/`post` scripts, and every `.npmrc` that npm may use: the project's own and that of an enclosing npm workspace root. For the compiler, it covers every file in its package. `jjh` compares them again before every run.
  - If they changed, the check does not run, your edits are kept, and `jjh` says they are unverified. `--rollback-on-verify-fail` rolls nothing back in that case. If the check had already failed in the same turn, changing it does not clear the failure.
  - If `jjh` cannot read the whole compiler, or part of it links outside its package, the check is not offered.
  - Approval does not cover other files that the script or `.npmrc` points to, such as programs in `node_modules`.
  - Your own `--verify-argv` is not asked about. `JJH_AUTO_VERIFY=off` disables detection.

## Jujutsu shipping tools & `/land`

Four `process`-tier tools close the loop from editing to landing changes on a remote:

- **`jj_bookmark`**: `create`, `set` (create or move to a revset), or `delete` bookmarks with strict git-ref validation and single-revision probing.
- **`jj_squash`**: folds changes (`--from`, `--into`, optional `--message` / `--use-destination-message`, `--keep-emptied`, and workspace-relative `paths`), returning the list of folded files and any resulting conflicts.
- **`jj_rebase`**: rebases via `-s` (source + descendants), `-b` (branch), or `-r` (revisions) onto `-d` (destination), rejecting dangerous whole-repo/immutable revsets (`all()`, `root()`, `immutable()`, `visible_heads()`, unbounded `..`/`::`) before prompting and returning structured conflict state.
- **`jj_git_push`**: pushes `--bookmark` / `--change` / `--tracked` / `--deleted` (plus optional `--remote` and `--dry-run`) and classifies failures into structured `pushError` categories (`auth`, `rejected`, `conflicts`, `empty_description`, `no_remote`, `network`). **Remote-mutation guard:** `jj_git_push` is always gated per call and is never auto-approved by `--permission-mode bypass`, `--yes`, or `--auto-exec` (and is disabled inside subagents).
- **`/land [bookmark] [--remote <name>] [-m <message>] [--dry-run]`** (in both `jjh tui` and `jjh chat`): describes dirty working-copy edits, checkpoints `@` into a fresh change, prints the stack + bookmark + exact push argv plan, and pushes only after explicit interactive confirmation.

## Parallel Jujutsu subagents (`task` tool)

The built-in `task` tool spawns one or more parallel subagent workers in ephemeral `jj workspace add` checkouts (isolated outside the parent workspace):

- **Single or parallel fan-out**: pass `{ prompt, name?, mode? }` or `{ tasks: [{ name, prompt, mode?, verifyArgv?, maxSteps?, model? }, ...], merge?, maxConcurrency? }` (up to 8 workers, default concurrency 4).
- **Per-worker isolation & verification**: each worker runs in its own ephemeral `jj` checkout with its own durable, replay-validated session log, recursion guard (`task` disabled inside workers), and optional verification + rollback gate (`--verify-argv` inherited or overridden with an allowlisted command; `verify: false` disables). Failed workers are rolled back and abandoned instead of polluting the parent history.
- **First-class Jujutsu merge & conflict surfacing**: when `merge` is true (default), clean non-empty `edit` workers are described (`subagent: <name>`) and merged into the parent working copy via `jj new`. Overlapping edits produce first-class `jj` conflicts materialized in `@`, and `task` returns structured `conflicts` and parsed `conflictHunks` (from `jj_conflict_hunks`) so the parent can resolve them directly with `fs_edit`.
- **Zero leaked workspaces**: ephemeral workspaces are always forgotten (`jj workspace forget`) and removed from disk in `finally`, even on errors or abort.
- **Live observability**: `subagent/start`, `subagent/end`, and `subagent/merge` events stream over `--json` NDJSON and drive a live `⚡ workers:` status row in `jjh tui`; approval previews show every worker's mode, name, and prompt before spawning.

## MCP client (stdio servers)

`jjh` connects to external stdio MCP servers (JSON-RPC 2.0 over newline-delimited stdio, zero runtime dependencies) and exposes their tools alongside the built-in tools as `mcp__<server>__<tool>`.

Configure servers globally in `~/.jjh/config.json` (or via `jjh config set mcpServers '<json>'`) or per-workspace in `<workspace>/.jjh/mcp.json` (workspace entries override global entries with the same name, once you [trust the project](#project-trust)):

```json
{
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "..." }
    }
  }
}
```

Each server entry accepts `command` (required), `args` (string array), `env` (string map), `cwd` (resolved relative to `--workspace`), `timeoutMs` (positive number), or `disabled: true`. Host LLM provider API keys (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `VENICE_API_KEY`, `JJH_API_KEY`) are stripped from the inherited MCP server environment by default unless explicitly supplied in `env`.

- **Permissions & hygiene**: MCP tools with `annotations.readOnlyHint === true` run at `readonly` tier (auto-approved); all other MCP tools run at `process` tier (gated per call, with formatted arguments shown in the approval preview). Outputs go through the same secret redactor, spill-to-disk truncation, and `<tool_result>` delimiting as built-in tools.
- **Filtering & checks**: `--allowed-tools`, `--disallowed-tools`, and `--require-tool` accept `mcp`, `mcp__*`, `mcp__<server>`, `mcp__<server>__*`, or exact `mcp__<server>__<tool>` names.
- **Inspection & health**: `jjh doctor` checks connectivity and tool counts for configured MCP servers; `/mcp` lists servers and tools inside `jjh tui` and `jjh chat`.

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
| **D3** loop + 4 hooks | `loop/loop.mjs` calls only `beforeStep`, `beforeTool`, `afterTool`, `beforeStop` in `runtime/hooks.mjs` | import-boundaries + e2e |
| **D4** headless CLI | `cli/main.mjs`: `--json` bounded NDJSON event stream, strict exit codes (0 ok, 1 run/validation, 2 usage, 130 aborted), commands `run/chat/tui/replay/validate/scrub/sessions/doctor/tools/smoke` | e2e |
| **D5** modules not packages | single repo, six modules, explicit wiring in `runtime/wire.mjs`, import lint static test | `import-boundaries.test.mjs` |
| **P1** permissions | `runtime/permissions.mjs` policy object: read-only auto-approve; write gates with persistable `allow_tool` / `allow_path` grants; process/network always gate per call with allowlist; grants/approvals logged as events; throwing check = deny + log + typed error | `tools-permissions.test.mjs` |
| **P2** compaction | `runtime/compaction.mjs` subsystem: threshold vs effective context window minus margin, turn-boundary only (overflow forced once), recent turns verbatim, pinned files retained, open tool_use/tool_result pairs never compacted across, running model-written summary, payload snapshot event | e2e compaction + `llm.test.mjs` overflow |
| **C1** parallel tool batches | `loop/tool-batch.mjs`: gates preflight in source order, allowed calls run concurrently (bounded `--tool-concurrency`, default 4), results recorded in source order, `executionMode: 'sequential'` forces a sequential batch, `concurrencyKey` serializes same-file writes/edits, rollback flags order mutating batches | `tool-concurrency.test.mjs` |
| **C2** structured compaction | `runtime/compaction-format.mjs` + `compaction.mjs`: transcript serialization (thinking omitted, tool results capped at 2000 chars), create/update structured checkpoint prompts with `<previous-summary>`, cumulative `<read-files>`/`<modified-files>` from session tool calls, summary event records format/files/prompt hash | `compaction-structured.test.mjs` |
| **C3** model fallback chain | `llm/fallback.mjs` + wiring: per-model retry budgets, switch on rate-limit/server/stream-drop/invalid-request, `llm/fallback` event, sticky active model, usage priced against the answering model | `model-fallback.test.mjs` |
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
- **Automatic verification**: when `--verify-argv` is not passed, the harness looks for a fast static check in the workspace and uses it automatically — an npm `typecheck` (then `check`) script, or `node_modules/typescript/bin/tsc --noEmit` when `tsconfig.json` and a `typescript` dependency are present. A detected command needs [project trust](#project-trust). Explicit `--verify-argv` always wins; set `JJH_AUTO_VERIFY=off` to disable detection.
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

`run` / `chat` / `tui` / `replay`: `--workspace <dir>`, `--provider mock|replay|openai|anthropic|venice`, `--fixture <file>`, `--script <json>`, `--session <file>`, `--resume <file>`, `--record <file>`, `--yes` / `--auto-write` / `--auto-exec`, `--sandbox local|seatbelt|docker` (`seatbelt` uses macOS `sandbox-exec` deny-default confinement: writes restricted to workspace + confined HOME/TMPDIR, host `$HOME` reads blocked, network denied; fails closed on non-macOS), `--docker-image <img>`, `--exec-allowlist a,b,c` (adds to the defaults: `jj`, `git`, `node`, `rg`, `ls`, `cat`, `blood`, `blood-dev`), `--pin <file>` (repeatable), `--pinned`, `--instructions <file|none>` (repo instruction file injected as `<repo_instructions>`; default `AGENTS.md`, `JJH_INSTRUCTIONS` overrides), `--skills <glob|none>` (project skill index — name, description, path from each `SKILL.md` frontmatter — injected once after instructions as `<repo_instructions>`; the model reads a matching `SKILL.md` on demand; default `.agents/skills/*/SKILL.md`, `JJH_SKILLS` overrides), `--memory <file|none>` (plain Markdown memory injected once per session as `<memory>`; default `~/.jjh/memory.md` + `.jjh/memory.md`, `JJH_MEMORY=off` disables, `JJH_MEMORY_MAX_BYTES` overrides the 8 KB cap), `--base-url <url>` (LLM endpoint override; `JJH_BASE_URL`), `--headroom-url <url>` (optional Headroom proxy; `JJH_HEADROOM_URL`; non-`/v1` URLs get `/v1` appended except for Anthropic), `--fallback-model <id>` (repeatable, or `JJH_FALLBACK_MODELS` / `fallbackModels` in config: ordered models tried when the primary model fails; each model keeps its own retry budget, a switch is logged as `llm/fallback` and sticks for later requests; `--max-cost` requires known pricing for every fallback model), `--max-read-bytes <n>` (cap on one file read or edit, default 2 MiB; `JJH_MAX_READ_BYTES`), `--max-glob-results <n>` (cap on `fs_glob` matches, default 500; `JJH_MAX_GLOB_RESULTS`), `--context-window`, `--compaction-margin`, `--recent-turns`, `--tool-result-max-bytes`, `--tool-concurrency <n>` (max tool calls run concurrently per step, 1 = sequential, default 4; `JJH_TOOL_CONCURRENCY`), `--max-steps`, `--max-cost <usd>` (session spend cap in USD across turns and parallel `task` subagents; `JJH_MAX_COST` or `maxCostUsd` in config; fails closed if the model has no known pricing unless `modelPricing` is configured), `--verify-argv '<json array>'` (auto-detected from `typecheck`/`check` scripts or `tsconfig.json` + TypeScript when omitted; `JJH_AUTO_VERIFY=off` disables), `--jj-snapshot`, `--rollback-on-verify-fail`, `--rollback-scope turn|mutation`, `--goal <text>`, `--json`. Anthropic requests send explicit `cache_control` breakpoints on the frozen system prefix and last tool (`CACHE_BREAKPOINTS`, 1h TTL) and round-trip thinking/tool_use blocks via `providerContent`. `chat` keeps one unsealed session across turns and seals on `/exit`, `/quit`, or EOF; `tui` does the same and seals on `/exit`, Ctrl+C (idle), Ctrl+D, or EOF.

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
| `openai`/`anthropic`/`venice` without a key sent `Bearer null`, exit 1 | exit 2 `API_KEY_REQUIRED`, no session file | set `OPENAI_API_KEY`/`ANTHROPIC_API_KEY`/`VENICE_API_KEY`, `JJH_API_KEY`, or `--api-key`; keyless OpenAI-compatible servers (Ollama, vLLM, llama.cpp via `--base-url`) need any dummy key |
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

## Capability evolution (pi → jj-harness)

Three capabilities adapted natively from the pi coding-agent harness (MIT, commit `3ae0194a72`):
parallel tool-call batches (`--tool-concurrency`), structured iterative compaction with cumulative
file-operation tracking, and an ordered model fallback chain (`--fallback-model`). Design,
evidence, gap analysis and validation live in
[`docs/capability-evolution/FINAL_CAPABILITY_EVOLUTION_REPORT.md`](docs/capability-evolution/FINAL_CAPABILITY_EVOLUTION_REPORT.md).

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
