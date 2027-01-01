# CAPABILITY_IMPLEMENTATION_PLAN — executed sequence

Scope: three approved capabilities (C1 parallel tool batches, C2 structured iterative compaction,
C3 model fallback chain). No pushes, PRs, deploys or dependency installs.

## Preconditions / baseline

- Working tree inspected: only pre-existing untracked `.beads.gate.lock` and `.beads/` (left alone).
- Baseline `npm test`: 413 tests, 412 pass, 0 fail, 1 skipped (Playwright absent), exit 0.
- Reversible strategy: all changes are local file edits/additions on `main`; no fixture re-recording
  needed (frozen prompt and tool schema list untouched).

## Task sequence

### Task 1 — C1 parallel tool-call batches

| Field | Content |
|---|---|
| Objective | Execute independent tool calls in one step concurrently with deterministic ordering, sequential override, and same-file serialization |
| Components | `src/loop/tool-batch.mjs` (new), `src/loop/loop.mjs`, `src/tools/builtin.mjs`, `src/runtime/config.mjs`, `src/cli/main.mjs`, `test/import-boundaries.test.mjs` (gate now inspects the loop module) |
| Requirements | Extract the tool loop into `loop/tool-batch.mjs`; add `executionMode: 'sequential'` to jj mutators + `task`; `concurrencyKey` (normalized path) on `fs_write`/`fs_edit`; FIFO bounded pool with `--tool-concurrency`/`JJH_TOOL_CONCURRENCY` (default 4, 1..16); pipelined preflight→launch so approvals keep "approved edit lands before next prompt"; sequential path keeps baseline interleaving; rollback flags order mutating batches |
| Dependencies | None |
| Acceptance | see `NATIVE_INTEGRATION_BLUEPRINT.md` C1 (a)–(h) |
| Validation | `node --test test/tool-concurrency.test.mjs`; existing `test/tui.test.mjs`, `test/jj-native.test.mjs`, `test/import-boundaries.test.mjs`; fixture replay tests |
| Risk / rollback | Medium (order semantics); rollback = `--tool-concurrency 1` |

### Task 2 — C2 structured iterative compaction with cumulative file tracking

| Field | Content |
|---|---|
| Objective | Replace raw-JSON compaction summaries with structured create/update checkpoint prompts, truncated transcripts, and cumulative read/modified file lists |
| Components | `src/runtime/compaction-format.mjs` (new), `src/runtime/compaction.mjs`, `src/llm/adapters/openai.mjs`, `src/llm/adapters/anthropic.mjs` |
| Requirements | Transcript serializer (thinking omitted, tool results capped 2000 chars, image metadata only); create vs update instruction sets with `<previous-summary>`; file ops derived from session `tool/call` events + derived assistant tool calls; file blocks appended to `<compaction_summary>`; additive compaction event fields; summarize `requestHash` v2 over prompt; adapters honor `request.prompt`/`request.system` with legacy fallback |
| Dependencies | None (independent of Task 1) |
| Acceptance | see blueprint C2 (a)–(i) |
| Validation | `node --test test/compaction-structured.test.mjs`; existing `hardening.test.mjs`, `loop.e2e.test.mjs`, `instructions.test.mjs`, `memory.test.mjs`, `image-input.test.mjs`, `session.test.mjs` |
| Risk / rollback | Low (additive event fields, deterministic prompt); rollback = revert files |

### Task 3 — C3 ordered model fallback chain

| Field | Content |
|---|---|
| Objective | Fail over to the next configured model when the active model fails after its own retry budget, and account usage on the answering model |
| Components | `src/llm/fallback.mjs` (new), `src/runtime/wire.mjs`, `src/runtime/config.mjs`, `src/runtime/hooks.mjs`, `src/loop/loop.mjs`, `src/llm/retry.mjs`, `src/llm/fixture.mjs`, `src/cli/main.mjs` |
| Requirements | Per-model retry wrappers + `FallbackLlmAdapter`; eligibility excludes abort/overflow/auth; buffered attempt events discarded on switch; sticky index; `llm/fallback` event; config/env/CLI resolution + validation + `--max-cost` pricing check; `currentModel()` delegation through retry/recorder; `cache/usage.model` uses the answering model |
| Dependencies | Can follow Task 1 (both touch `src/loop/loop.mjs`/CLI catalog; done after Task 1 to avoid conflicts) |
| Acceptance | see blueprint C3 (a)–(h) |
| Validation | `node --test test/model-fallback.test.mjs`; existing `llm.test.mjs`, `cost-budget.test.mjs`, `cli-options.test.mjs`, `cli-contract.test.mjs` |
| Risk / rollback | Medium (wiring/adapter factory refactor); rollback = omit fallback config (single-adapter path preserved) |

### Task 4 — Integration, docs, final verification

| Field | Content |
|---|---|
| Objective | Document flags/config/events, run full suite + release build, record evidence |
| Components | `README.md`, `docs/capability-evolution/*.md` |
| Validation | `npm test`; `npm run build`; `node dist/cli/main.mjs -h --all` shows new flags |
| Acceptance | Full suite green, build succeeds, required deliverables present |

## Execution outcome

All four tasks completed. `npm test`: 433 tests, 432 pass, 0 fail, 1 skipped, exit 0
(+20 new tests). `npm run build` succeeded (`dist/`). No dependency changes, no fixture changes.
