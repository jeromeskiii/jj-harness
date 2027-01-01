# TARGET_BASELINE — Project A: jj-harness (`jjh`)

Protocol: AUTONOMOUS CAPABILITY ACQUISITION & ARCHITECTURAL EVOLUTION PROTOCOL v3.0
Phase I output. Captured before implementation on branch `main` (jj-harness 0.1.16).

## 1. Project identity

`jjh` is a **confined coding-agent harness implementing TheHarnesGuide.md, built for Jujutsu (jj)
workspaces**. Zero runtime dependencies, Node 24 ESM, headless CLI first, with an interactive REPL
(`chat`) and a zero-dependency full-screen TUI. Built-in session logs are append-only JSONL and every
run is replay-validated.

Non-negotiable identity constraints (verified from source and static gates):

| Constraint | Evidence |
|---|---|
| Exactly six source modules: `session`, `llm`, `tools`, `loop`, `runtime`, `cli` | `test/import-boundaries.test.mjs` ("src/ contains exactly the six modules") |
| Import direction: lower layers never import higher ones | `ALLOWED` map in `test/import-boundaries.test.mjs` |
| Only `src/runtime/config.mjs` reads `process.env` | `test/import-boundaries.test.mjs` |
| Loop stays minimal (≤ 310 lines), no feature flags; exactly four hooks (`beforeStep`, `beforeTool`, `afterTool`, `beforeStop`) | `test/import-boundaries.test.mjs`; baseline `src/loop/loop.mjs` = 306 lines |
| Frozen runtime system prompt `jjh-prompt-1` (K1/K3 fixtures versioned against it) | `src/runtime/prompts.mjs`, `src/session/derive.mjs`, `fixtures/week1-hello.jsonl` |
| Deterministic tool schema fingerprint (`toolsHash`) and request fingerprint (`requestHash`) per `llm/request` | `src/session/derive.mjs`, `src/tools/registry.mjs`, `src/llm/fixture.mjs` |
| Zero runtime dependencies; Node ≥ 24 | `package.json` (`dependencies` absent, `engines.node >= 24`) |
| Session logs live outside the workspace (`~/.jjh/sessions/`), confined child `HOME` | `src/runtime/config.mjs`, README |

## 2. Architecture discovered (evidence-based)

- **D1 session** (`src/session/`): `SessionLog` append-only JSONL with redaction; versioned
  `deriveMessages` (v1) rebuilds the LLM payload from events; `validateReplay` re-derives and checks
  every `llm/request` and `compaction` snapshot; crash-safe pairing repair (`repair.mjs`); retention policy.
- **D2 seams**:
  - LLM (`src/llm/`): `MockLlmAdapter`, `OpenAiCompatibleAdapter` (OpenAI + Venice),
    `AnthropicMessagesAdapter`, `ReplayLlmAdapter`/`RecordingLlmAdapter`, wrapped by
    `RetryingLlmAdapter` (jittered backoff, stream-drop repair, typed `LlmError` taxonomy).
  - Tools (`src/tools/`): `createToolRegistry` (schema validation, canonical JSON, frozen sorted
    schema list, UI rendering) + `builtin.mjs` (21 built-in tools incl. `fs_*`, `process_exec`, `jj_*`,
    `task`, `todo_write`).
  - FS/Process (`src/runtime/fs-local.mjs`, `process-local.mjs`, `sandbox-docker.mjs`, `sandbox-seatbelt.mjs`).
  - Config/Secrets (`src/runtime/config.mjs`).
- **D3 loop** (`src/loop/loop.mjs`, 306 lines baseline): turn/step loop; calls only the four hooks;
  collects a stream (`collect.mjs`), executes tool calls one at a time, handles overflow compaction once.
- **D4 CLI** (`src/cli/main.mjs`, ~1960 lines): one `CLI_OPTIONS` catalog feeding parser, help,
  per-command help, validation and shell completions; NDJSON `--json`; strict exit codes; commands
  `run/chat/tui/replay/validate/scrub/sessions/doctor/tools/smoke/config/memory/completion`.
- **Runtime composition** (`src/runtime/wire.mjs`): explicit composition root; hooks implement
  assembly/injection/compaction/cache checks, permission policy, truncation/spill/redaction,
  verification/rollback, skill gateway, MCP client, subagents, cost cap.
- **P2 compaction** (`src/runtime/compaction.mjs`): threshold/overflow triggered, turn-boundary only,
  recent turns retained, pinned blocks retained, open tool pairs preserved, two stages (tool-result
  elision → model summary), payload snapshots in the log.

## 3. Capability baseline

### Fully implemented (VERIFIED by suite)

- Event-sourced sessions, derive v1, replay validator, crash repair, retention.
- Streaming LLM seam with retry taxonomy, overflow routing, record/replay fixtures.
- Confined FS + process seams (local, macOS seatbelt, Docker), argv-only allowlist.
- 21 built-in tools, permission modes/grants, approvals with previews, skill gateway.
- Compaction (elision + summary), pinned files, memory blocks, image attachments.
- jj integration (status/diff/log/show/conflicts/describe/checkpoint/undo/bookmark/squash/rebase/push),
  `/land`, per-mutation checkpoints, rollback scopes, automatic verification.
- Parallel jj subagents (`task`), MCP stdio client, custom slash commands, lifecycle hooks.
- TUI (streaming, approval previews, autocomplete, todo checklist, context/cost meter, queued steering).
- Cost estimation/spend cap, doctor, sessions management, completion, release build (BLA).

### Gaps relevant to this evolution (VERIFIED by reading source)

| Gap | Evidence in baseline |
|---|---|
| Tool calls in one assistant message execute strictly one after another | `src/loop/loop.mjs` tool loop (`for (const call of stream.toolCalls)`) |
| Compaction summary prompt sends raw `JSON.stringify(messages)` (full tool results, all fields), and `previousSummary` is passed but never rendered into the prompt by either live adapter | `src/runtime/compaction.mjs` `summarizeRequest`; `src/llm/adapters/openai.mjs` / `anthropic.mjs` `summarize()` |
| Compaction loses track of files read/modified once their messages are dropped | no file-op tracking in `compaction.mjs` or `derive.mjs` |
| One model per run: a retryable failure after retries is fatal even when another model is configured/available | `src/runtime/wire.mjs` builds a single inner adapter; `RetryingLlmAdapter` throws after `maxAttempts` |
| Loop line budget (≤ 310) left only 4 lines of headroom | `src/loop/loop.mjs` = 306 lines; static gate in `test/import-boundaries.test.mjs` |

### Known limitations recorded (not in scope of this run)

- `--sandbox local` is not a sandbox (documented in README).
- Compaction threshold uses one configured `contextWindow`; per-model context windows are manual.
- Live provider smoke requires real credentials (manual release check).
- One test is skipped when Playwright is absent (`capture: live Playwright driver...`, baseline and final).

## 4. Baseline validation (observed before any modification)

```
$ npm test
ℹ tests 413
ℹ pass 412
ℹ fail 0
ℹ skipped 1
EXIT:0
```

Working tree at start: `?? .beads.gate.lock`, `?? .beads/` (pre-existing unrelated untracked state,
left untouched). No tracked modifications.

## 5. Architectural constraints for acquisition

1. New code must live inside the six modules; new files must follow the import-direction map.
2. `loop.mjs` must stay ≤ 310 lines and keep calling only the four hooks.
3. No new runtime dependencies.
4. Frozen system prompt and existing tool schemas must not change unless `fixtures/week1-hello.jsonl`
   is deliberately re-recorded; this run avoids tool-schema changes by attaching concurrency metadata
   outside the frozen definition list.
5. All behavior variance must remain in hooks/loop module, with every effect auditable in the session log.
6. `config.mjs` stays the only `process.env` reader; new config options are validated fail-closed (exit 2).
