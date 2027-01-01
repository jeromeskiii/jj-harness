# FINAL_CAPABILITY_EVOLUTION_REPORT

Protocol: AUTONOMOUS CAPABILITY ACQUISITION & ARCHITECTURAL EVOLUTION PROTOCOL v3.0
Project A: `/Users/ohmskiii/Builds/Harnesses/harnesses/jj-harness` (jj-harness 0.1.16, MIT)
Project B: `/Users/ohmskiii/pi` (pi-monorepo @ `3ae0194a72af8033049b6b9afded174d718f1086`, MIT)
Date: 2026-12-31 (America/Los_Angeles)

## 1. Final capability table

| Capability | Initial State | Final State | Verification | Independence |
|---|---|---|---|---|
| C1 Parallel tool-call batches (`--tool-concurrency`) | MISSING — one tool at a time in `loop.mjs` | IMPLEMENTED + VERIFIED — `src/loop/tool-batch.mjs`; ordered gates, bounded concurrent execution, source-ordered results, sequential override (`executionMode`), same-file serialization (`concurrencyKey`), rollback-ordered mutating batches | `test/tool-concurrency.test.mjs` (7 tests) + full suite; live mock run + replay validation; TUI approval and rollback suites pass | No pi runtime/code; own JS inside `loop` module |
| C2 Structured iterative compaction + cumulative file tracking | INFERIOR — raw JSON summarize prompt, `previousSummary` unused by adapters, full tool results, no file tracking | IMPLEMENTED + VERIFIED — `src/runtime/compaction-format.mjs`; create/update checkpoint prompts with `<previous-summary>`, text transcript with 2000-char tool-result cap, cumulative `<read-files>`/`<modified-files>` in summary + event | `test/compaction-structured.test.mjs` (7 tests) + full suite; `validateReplay` ok across two compactions | Own prompt/serializer; attribution comment only |
| C3 Ordered model fallback chain (`--fallback-model`) | PARTIAL — retries within one model, no model switch | IMPLEMENTED + VERIFIED — `src/llm/fallback.mjs`; per-model retry budgets, switch on rate-limit/server/stream-drop/invalid-request, sticky model, `llm/fallback` event, usage priced on answering model, config validation + max-cost pricing check | `test/model-fallback.test.mjs` (6 tests) + full suite; stubbed live provider run + replay validation | Own adapter; no pi model registry/packages |

## 2. Selected capabilities

- **C1** Parallel tool-call execution with deterministic ordering and per-file mutation queue
  (pi: `agent-loop.ts`, `file-mutation-queue.ts`).
- **C2** Structured iterative compaction with transcript serialization, tool-result truncation and
  cumulative file-operation tracking (pi: `compaction/compaction.ts`, `compaction/utils.ts`).
- **C3** Ordered model fallback chain adapted from pi's virtual-model retry routing
  (`docs/virtual-models.md`).

## 3. Rejected and deferred capabilities

- **Rejected:** truncation helpers (jj already spills with `toolResultMaxBytes`); skills/prompt
  templates/themes (jj has skills index + `.jjh/commands`).
- **Deferred:** extension system, codemode (tool schema change would force fixture re-record),
  session tree/branch summarization, session export (highest-scoring next candidate), project trust,
  model catalog/custom providers, MCP OAuth/resources, split-turn compaction, RPC/SDK.
  See `CAPABILITY_GAP_MATRIX.md`.

## 4. Native implementations completed

- `src/loop/tool-batch.mjs` (new) — batch execution engine; `src/loop/loop.mjs` slimmed 306 → 169 lines.
- `src/runtime/compaction-format.mjs` (new) — transcript serializer, structured prompts, file-op helpers.
- `src/llm/fallback.mjs` (new) — fallback adapter.
- Metadata/plumbing: tool `executionMode`/`concurrencyKey`, config/CLI/env flags, adapter prompt
  contract, per-model wiring, model reporting through hooks/loop, `currentModel()` delegation.

## 5. Files and components changed

Tracked source (12 modified, 3 added):

```
src/cli/main.mjs                     --fallback-model, --tool-concurrency options + wiring
src/llm/adapters/anthropic.mjs       summarize honors request.prompt/system (legacy fallback)
src/llm/adapters/openai.mjs          summarize honors request.prompt/system (legacy fallback)
src/llm/fixture.mjs                  RecordingLlmAdapter.currentModel()
src/llm/retry.mjs                    RetryingLlmAdapter.currentModel()
src/llm/fallback.mjs                 NEW — FallbackLlmAdapter, isFallbackError
src/loop/loop.mjs                    uses runToolBatch; answering-model usage logging
src/loop/tool-batch.mjs              NEW — preflight/execute/finalize, pool, key chains
src/runtime/compaction.mjs           structured summarize request, file lists, additive event fields
src/runtime/compaction-format.mjs    NEW — prompts, serializer, file-op tracking
src/runtime/config.mjs               toolConcurrency + fallbackModels validation/resolution
src/runtime/hooks.mjs                beforeStep returns model + resolveModel
src/runtime/wire.mjs                 per-model adapter/retry factory + fallback wiring
src/tools/builtin.mjs                executionMode on jj mutators/task; concurrencyKey on fs_write/fs_edit
test/import-boundaries.test.mjs      hook-call gate now inspects the loop module files
test/tool-concurrency.test.mjs       NEW — 7 tests
test/compaction-structured.test.mjs  NEW — 7 tests
test/model-fallback.test.mjs         NEW — 6 tests
README.md                            layout, options, decision coverage rows, capability-evolution pointer
docs/capability-evolution/*.md       this 7-document artifact set
```

## 6. New dependencies introduced

**None** (runtime or dev). Zero-runtime-dependency identity preserved.

## 7. Existing functionality preserved

- Frozen system prompt `jjh-prompt-1` and `fixtures/week1-hello.jsonl` unchanged; fixture replay
  passes with the same `toolsHash` (new tool metadata is outside the frozen schema list).
- Six-module boundary and import direction unchanged; `process.env` still read only in `config.mjs`
  (new env vars resolved there).
- Loop ≤ 310-line gate and four-hook rule preserved (loop module still calls only the four hooks).
- Event-sourced session/derive/validate semantics preserved; new event fields/types are additive.
- Permission/approval UX, jj checkpoints, rollback scopes, TUI, MCP, subagents, cost cap, build all
  pass their existing tests.

## 8. Actual validation results

```
npm test            → 433 tests, 432 pass, 0 fail, 1 skipped (Playwright absent), EXIT 0
                      (baseline: 413 tests, 412 pass, 0 fail, 1 skipped, EXIT 0)
npm run build       → succeeded, dist/cli/main.mjs help shows both new flags
new suites          → tool-concurrency 7/7, compaction-structured 7/7, model-fallback 6/6
```

Detailed level-by-level evidence (Levels 1–7) is in `CAPABILITY_VALIDATION_REPORT.md`.

## 9. Gate results

| Gate | Result |
|---|---|
| 1 Evidence | PASS — pi sources/docs read and cited; pi evidence labeled IMPLEMENTED/DOCUMENTED |
| 2 Relevance | PASS — targeted three verified baseline gaps |
| 3 Compatibility | PASS — six modules, zero deps, frozen prompt/tool schema untouched, fixtures unchanged |
| 4 Design | PASS — blueprint with rejected alternatives and native ownership |
| 5 Implementation | PASS — reachable through real runtime paths (`createRuntime`, TUI, CLI) |
| 6 Verification | PASS — 20 new tests + 432/433 full suite, build ok |
| 7 Independence | PASS — pi not required at runtime; attribution comments only |

## 10. Outstanding risks / incomplete work

- Live provider smoke not run (no credentials used); fallback verified against a stubbed fetch only.
- No timing benchmark of parallel tool execution; `process_exec` overlap not directly exercised.
- Compaction summary quality with a real model is untested (request structure is verified).
- Fallback models share the configured `contextWindow`; switching models loses primary prompt cache.
- When `--jj-snapshot` / `--rollback-on-verify-fail` is active, batches with mutating calls run
  sequentially (snapshot correctness over speed).
- Parallel batches can interleave tool-internal audit events (e.g. `todo/update`) in completion
  order; tool call/result records stay source-ordered.
- Nothing pushed, no PR opened (per protocol: no push/PR unless authorized).

## 11. Recommended next improvements

1. **Session export (HTML/Markdown)** — B10, scored 4.0 ACQUIRE, not selected only to keep this run
   bounded; deterministic renderer over the event log with redaction preserved, exposed as
   `jjh export` + `/export` in chat/TUI.
2. **Per-model capability metadata** (`contextWindow`, pricing, vision) resolved from a local catalog
   or config map, so compaction thresholds and image preflight follow the active/fallback model.
3. **Concurrency telemetry** — log `tool/batch` timing/overlap metrics as events so replay can show
   the speedup and `process_exec` overlap can be covered by an integration test.
4. **Project trust for project-local `.jjh/` config** — gate `.jjh/mcp.json` / `.jjh/hooks.json`
   execution from untrusted clones without breaking the current default.
