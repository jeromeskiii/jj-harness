# CAPABILITY_VALIDATION_REPORT

Evidence captured after implementation on `main` (jj-harness 0.1.16). Commands and results below
were actually executed; everything else is marked as not executed.

## 1. Commands actually run (final state)

```
$ npm test
ℹ tests 433
ℹ pass 432
ℹ fail 0
ℹ skipped 1
ℹ duration_ms 9636.470417
EXIT:0

$ node --test test/tool-concurrency.test.mjs        → 7 tests, 7 pass, 0 fail
$ node --test test/compaction-structured.test.mjs   → 7 tests, 7 pass, 0 fail
$ node --test test/model-fallback.test.mjs          → 6 tests, 6 pass, 0 fail
$ npm run build                                     → "build-dist: jjh 0.1.16 -> dist/"
$ node src/cli/main.mjs -h --all | grep -i "fallback-model\|tool-concurrency"
  --fallback-model <id>   Fallback model tried when the primary model fails (repeatable/comma-separated; or JJH_FALLBACK_MODELS)
  --tool-concurrency <n>  Max tool calls run concurrently per step (1 = sequential; default 4)
$ node dist/cli/main.mjs -h --all | grep ...        → same two lines (built dist works)
```

Skipped test (also skipped at baseline): `capture: live Playwright driver is skipped when the
package is absent` — Playwright is not a harness dependency.

Not executed: live provider smoke against real OpenAI/Anthropic/Venice endpoints (requires
credentials; unchanged manual release gate). No pi test suite was run (pi evidence is source-level).

## 2. Verification levels per capability

### C1 — Parallel tool-call batches

| Level | Status | Evidence |
|---|---|---|
| 1 Component validation | **VERIFIED** | `test/tool-concurrency.test.mjs`: two deferred-gated calls both start before either resolves (no timing); sequential tool forces ordered start; `concurrencyKey` serializes same-key and overlaps different keys |
| 2 Contract validation | **VERIFIED** | `tool/call` / `tool/result` events in source order (parallel and `toolConcurrency: 1`); `config.toolConcurrency` validation (0, 2.5 rejected with `CONFIG_INVALID`; env honored); CLI help shows flag |
| 3 Integration validation | **VERIFIED** | Live mock run with two `fs_write` calls to one file: final file contains the second write, results in source order, `validateReplay` ok |
| 4 Behavioral verification | **VERIFIED** | TUI approval tests (single write approval, double-tap `yy` only approves the current write, `a.txt` exists while `b.txt` still waits); rollback mutation tests (`jj-native.test.mjs`) still pass |
| 5 Regression validation | **VERIFIED** | Full suite 432 pass / 0 fail; golden fixture replay (`fixtures/week1-hello.jsonl`) passes unmodified (tool schema fingerprint unchanged) |
| 6 Independence validation | **VERIFIED** | No pi import/path/dependency in `src/loop/tool-batch.mjs`; works in replay/mock/live paths |
| 7 Operational validation | **PARTIAL** | Abort signal forwarded per call; bounded pool (FIFO); no timing/latency benchmark run; parallel `process_exec` overlap not directly exercised (only fake tools + sync FS writes) |

### C2 — Structured iterative compaction with cumulative file tracking

| Level | Status | Evidence |
|---|---|---|
| 1 Component validation | **VERIFIED** | `test/compaction-structured.test.mjs`: serializer (thinking omitted, 2000-char cap, marker, image metadata), create/update prompts deterministic, file-list helpers |
| 2 Contract validation | **VERIFIED** | Summarize request carries `prompt`/`system`/`summaryFormat`/`requestHash` v2; compaction event gains `summaryFormat`, `serializedChars`, `toolResultsTruncated`, `readFiles`, `modifiedFiles`; both live adapters send custom prompt/system and keep legacy fallback when absent |
| 3 Integration validation | **VERIFIED** | `CompactionSubsystem.compact` on a real `SessionLog`: structured prompt sent, tool result truncated, file lists in `<compaction_summary>`, `validateReplay` ok; second compaction is `update` and cumulative lists survive dropped history |
| 4 Behavioral verification | **VERIFIED** | Fallback-without-LLM path records format/files and local summary; e2e overflow compaction tests (`llm.test.mjs`) and memory/instructions retention tests pass |
| 5 Regression validation | **VERIFIED** | Full suite; hardening pairing tests, image microcompact, session derive/validator tests pass |
| 6 Independence validation | **VERIFIED** | Local prompt strings/serializer in `src/runtime/compaction-format.mjs`; pi attribution comment only |
| 7 Operational validation | **PARTIAL** | Deterministic prompt/hash verified; no live-model summary quality evaluation run (summary quality is model-dependent) |

### C3 — Model fallback chain

| Level | Status | Evidence |
|---|---|---|
| 1 Component validation | **VERIFIED** | `test/model-fallback.test.mjs`: partial-text discard on switch, sticky index, eligibility (`AUTH`/`ABORTED`/`CONTEXT_OVERFLOW`/aborted-signal do not switch), exhaustion propagates last error, summarize/repair follow the chain |
| 2 Contract validation | **VERIFIED** | `llm/fallback` event shape; `FallbackLlmAdapter.currentModel()`; config/env/user-config resolution with validation, dedupe, primary removal, `--max-cost` pricing check; CLI empty-value rejection (exit 2) |
| 3 Integration validation | **VERIFIED** | Live stub run (`provider: 'venice'`, `fetchImpl`): two retries on primary model, one `llm/fallback`, backup SSE answer, `cache/usage.model` = backup, `validateReplay` ok |
| 4 Behavioral verification | **VERIFIED** | `res.text` from fallback model; retry events per model as designed |
| 5 Regression validation | **VERIFIED** | Full suite; `llm.test.mjs` (`rt.inner.kind === 'anthropic'` still holds in single-model path), cost budget tests pass |
| 6 Independence validation | **VERIFIED** | Local `FallbackLlmAdapter`; no pi runtime/code |
| 7 Operational validation | **PARTIAL** | Cost accounting on answering model verified structurally (usage event model); no long-running live failover soak; per-model context window still configured globally (documented limitation) |

## 3. Baseline vs final

| Metric | Baseline | Final |
|---|---|---|
| `npm test` tests | 413 | 433 |
| Pass | 412 | 432 |
| Fail | 0 | 0 |
| Skipped | 1 | 1 |
| Exit code | 0 | 0 |
| `src/loop/loop.mjs` lines | 306 | 169 |
| New test files | — | 3 (20 tests) |
| Runtime dependencies | 0 | 0 |
| Fixture files changed | — | none |
| `npm run build` | (not run at baseline) | succeeds |

## 4. Claims not verified / limitations

- No live provider request was made; live interoperability is exercised only through stubbed fetch.
- No benchmark of parallel speedup; concurrency is proved behaviorally with deferred promises.
- Compaction summary quality with a real model is untested (structure of request is verified).
- Fallback models are assumed to share `--context-window`; switching loses prompt cache on the
  primary model.
- Parallel batches are forced sequential when `--jj-snapshot`/`--rollback-on-verify-fail` is active
  and any call mutates (checkpoint correctness over speed).
- `todo/update` or other tool-internal audit events inside a parallel batch can appear in completion
  order; `tool/call`, `tool/result`, `worktree/mutation`, and `mutation` stay source-ordered.
