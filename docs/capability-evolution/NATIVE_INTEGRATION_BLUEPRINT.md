# NATIVE_INTEGRATION_BLUEPRINT — Project A native designs

Phase V output. Three capabilities, each owned by an existing jj-harness module; no new module,
no new runtime dependency, no frozen prompt/tool-schema change.

---

## C1 — Parallel tool-call batches (B1 + B2)

**Objective.** Overlap independent tool calls from one assistant message while preserving jj's
deterministic, auditable event log and approval UX.
**Gap resolved.** `src/loop/loop.mjs` executed every tool call serially (baseline lines 116-272).

**Ownership.** `src/loop/` (new `tool-batch.mjs` + slimmed `loop.mjs`); tool metadata in
`src/tools/builtin.mjs`; config in `src/runtime/config.mjs`; CLI flag in `src/cli/main.mjs`.

**Public interface (loop module).**
`runToolBatch({ session, llm, tools, hooks, config, fs, process, turn, step, toolCalls, signal })`
→ `Promise<void>`; appends `tool/call`, `tool/repair`, permission events, `tool/result` (unchanged
event shapes).

**Tool metadata (not part of the frozen schema list).**
- `executionMode: 'sequential'` — if any call in the batch targets such a tool (or an unknown tool),
  the whole batch runs sequentially (pi rule). Applied to mutating jj tools (`jj_describe`,
  `jj_checkpoint`, `jj_undo`, `jj_bookmark`, `jj_squash`, `jj_rebase`, `jj_git_push`) and `task`.
- `concurrencyKey(args)` — calls with the same non-null key execute serially in source order, calls
  with different keys or no key run concurrently. Applied to `fs_write` and `fs_edit` (normalized
  `path`).

**Execution semantics.**
1. Fully sequential path (`toolConcurrency === 1`, a sequential tool in the batch, or rollback
   checkpointing enabled on a batch containing a mutating tool): preflight → execute → finalize per
   call, exactly the baseline event interleaving.
2. Parallel path: for each call in source order, run preflight (append `tool/call`, parse/validate,
   one arg-repair round-trip, `beforeTool` gate incl. approval prompt and jj snapshot). Launch the
   execution immediately after its own gate (so an approved edit lands before the next approval
   prompt) under a FIFO bounded pool (`toolConcurrency`, default 4, max 16) and per-key promise
   chains. After all executions settle, run `afterTool` (truncate/spill/redact/hooks/mutation events)
   and append `tool/result` in source order.

**State & concurrency.** No new persisted state. Concurrency is bounded; session `append` stays in
the loop's turn/step; tool-internal audit events (e.g. `todo/update`) may appear in completion
order; `tool/call` and `tool/result` keep source order.

**Config & validation.** `--tool-concurrency <n>`, `JJH_TOOL_CONCURRENCY`, default `4`; integer
1..16 else `ConfigError` (`CONFIG_INVALID`, exit 2). CLI value must be numeric (`expected number`).

**Failure handling.** Preflight fail-closed behavior unchanged (unknown tool, schema error, permission
throw = deny). Abort signal threaded to every execution. Denied/invalid calls produce immediate
results without blocking siblings.

**Acceptance criteria.** (a) two gated calls overlap (proved without timing); (b) source-ordered
`tool/call`/`tool/result`; (c) sequential tool forces sequential batch; (d) same-key calls serialize,
different keys overlap; (e) `toolConcurrency: 1` preserves baseline interleaving; (f) same-file
writes land in source order in a live run and replay validates; (g) rollback flags keep mutating
batches ordered; (h) full suite + TUI approval tests pass.

**Rollback/disablement.** `--tool-concurrency 1` (or `JJH_TOOL_CONCURRENCY=1`) restores exact
baseline behavior; deleting `tool-batch.mjs` is not required to disable concurrency.

---

## C2 — Structured iterative compaction with cumulative file tracking (B3 + B4 + B5)

**Objective.** Make compaction summaries a structured, iterative checkpoint instead of a raw JSON
dump, and keep file-operation context across compactions.
**Gap resolved.** `CompactionSubsystem.compact()` built `requestHash` over raw `messages`, passed
`previousSummary` that neither live adapter rendered, sent full tool results, and tracked no files.

**Ownership.** `src/runtime/compaction-format.mjs` (new, runtime module); `src/runtime/compaction.mjs`
(uses it); `src/llm/adapters/{openai,anthropic}.mjs` (honor `request.prompt` / `request.system` with
legacy fallback).

**Data contracts.**
- `buildSummaryRequest({ messages, previousSummary, maxToolResultChars = 2000 })` →
  `{ kind: 'create'|'update', system, prompt, serializedChars, toolResultsTruncated }`.
  Prompt = optional `<previous-summary>` block + lead sentence + `# Conversation` (plain-text
  transcript) + `# Instructions` (checkpoint format: Goal, Constraints & Preferences, Progress
  Done/In Progress/Blocked, Key Decisions, Next Steps, Critical Context; create vs update rules).
- Transcript lines: `[User]`, `[User attachment]` (image metadata only), `[Assistant]`,
  `[Assistant tool calls]: name(k=v, ...)`, `[Tool result (name[, error])]` with results truncated at
  2000 chars + `[... N more characters truncated]` marker; `thinking` omitted.
- `collectFileOps({ messages, events })` reads `tool/call` events (append-only log) and assistant
  `toolCalls` in derived messages (fork coverage) mapping `fs_read`→read, `fs_write`→written,
  `fs_edit`→edited. `computeFileLists` → `readFiles` (read-only, sorted), `modifiedFiles`
  (written ∪ edited, sorted). `formatFileOperations` → `<read-files>` / `<modified-files>` blocks.
- `summarize` request gains `prompt`, `system`, `summaryFormat`; `requestHash` =
  `hashValue({ kind: 'summarize', version: 2, prompt })` (deterministic; recorded in fixtures).
- Compaction event gains additive fields: `summaryFormat`, `serializedChars`,
  `toolResultsTruncated`, `readFiles`, `modifiedFiles`.
- `<compaction_summary>` message content appends the file blocks after the summary text; prefix
  unchanged so `isTurnStart`, pinned/retention logic and derive are unaffected.

**State & persistence.** File ops are derived, not stored separately — the session log is the single
source of truth; sets are idempotent so compactions remain cumulative across drops and forks.
`runningSummary` continues to come from the last `compaction` event.

**Failure handling.** If `llm.summarize` is absent or returns non-string, the local fallback summary
is used and still receives file blocks + structured event fields. `request.prompt` absent (older
callers) falls back to the legacy JSON prompt in both live adapters.

**Acceptance criteria.** (a) structured create/update prompts; (b) raw JSON no longer sent;
(c) tool results capped at 2000 chars; (d) previous summary embedded on second compaction;
(e) cumulative file lists survive dropped history; (f) fallback path records format/files;
(g) live adapters prefer `request.prompt`/`system` and keep legacy fallback; (h) replay validation
passes after compactions; (i) existing compaction/overflow tests pass.

**Rollback/disablement.** No flag needed: adapters keep legacy behavior when `prompt` is absent, and
old logs remain valid (new event fields are additive; derive reads only `postMessages`).

---

## C3 — Ordered model fallback chain (B6 adapted)

**Objective.** When the primary model fails with a model-specific/transient error after its retry
budget, serve the request from the next configured model and keep using it.
**Gap resolved.** One model per run; exhausted retries were fatal even with other models available.

**Ownership.** `src/llm/fallback.mjs` (new); `src/runtime/wire.mjs` (per-model adapters/retry
wrappers + fallback wrapper); `src/runtime/config.mjs` (`fallbackModels` validation/pricing);
`src/runtime/hooks.mjs` + `src/loop/loop.mjs` (model reporting); `src/llm/retry.mjs` +
`src/llm/fixture.mjs` (`currentModel()` delegation); `src/cli/main.mjs` (`--fallback-model`).

**Interfaces.**
- `FallbackLlmAdapter({ targets: [{ model, inner }], onFallback })`; methods `stream`,
  `summarize`, `repairToolArgs`, `currentModel()`, `kind: 'fallback'`.
- Fallback triggers (`isFallbackError`): `LLM_RATE_LIMIT`, `LLM_SERVER_ERROR`, `LLM_STREAM_DROP`,
  `LLM_INVALID_REQUEST`, any retryable classification — never aborts or
  `LLM_CONTEXT_OVERFLOW` (compaction owns that) or `LLM_AUTH_ERROR`.
- Each target owns its own `RetryingLlmAdapter`, so every model gets the full retry budget before
  the chain advances. Failed-attempt events are buffered inside the wrapper and discarded on switch
  (no duplicated partial text). The active index is sticky; `summarize`/`repairToolArgs` follow the
  chain. `onFallback` → `session.append('llm/fallback', { from, to, index, code, status, message })`.
- Config: `--fallback-model <id>` (repeatable/comma), `JJH_FALLBACK_MODELS`, config key
  `fallbackModels` (comma string or array). Validated (`ConfigError` exit 2), deduped, primary model
  removed. `--max-cost` fails closed (`COST_PRICING_UNKNOWN`) when any fallback model lacks known
  pricing. Applied only to live providers (`openai`, `venice`, `anthropic`); mock/replay keep the
  single-adapter path.
- Model reporting: `hooks.beforeStep` returns `model` and `resolveModel()` from
  `llm.currentModel()`; the loop uses them for the request and for `cache/usage.model`, so cost
  accounting is priced against the model that answered.

**Concurrency/state.** Index is in-memory per runtime; the transcript of active model is recorded
per step through `cache/usage.model` and `llm/fallback` events. Session header `model` stays the
selected (primary) model.

**Limitations (documented).** Compaction threshold still uses the configured `contextWindow`; fallback
models are assumed to share it (set `--context-window` if not). A fallback switch can lose the
primary model's prompt cache.

**Acceptance criteria.** (a) switch on eligible error with partial-text discard; (b) sticky switch;
(c) auth/abort/overflow/exhaustion keep their errors; (d) summarize/repair follow the chain;
(e) config resolution from CLI/env/user config with validation and pricing check; (f) CLI rejects
empty value; (g) live stub run logs retries per model, one `llm/fallback`, usage on the answering
model, replay validates; (h) no fallback configured = exact previous wiring.

**Rollback/disablement.** Omit `--fallback-model` / `JJH_FALLBACK_MODELS` / `fallbackModels`.

---

## Alternatives considered and rejected

| Capability | Chosen option | Alternatives rejected | Why |
|---|---|---|---|
| C1 | Extend loop module with `tool-batch.mjs` | (A) in-place loop growth (violates ≤ 310 line gate); (B) worker threads/process pool (unneeded complexity; tools are async I/O); (C) unbounded `Promise.all` (no bound for `process_exec`) | Lowest complexity respecting module and loop gates |
| C2 | Native formatter module + adapter prompt contract | (A) adapters build prompts themselves (duplicates logic; divergence risk); (B) structured JSON summary schema (model compliance risk); (C) storing file ops in a new session event (duplicate source of truth vs append-only log) | Single source of truth, replay-safe, additive |
| C3 | Ordered fallback chain adapter | (A) full virtual-model routing callbacks/extensions (requires extension system); (B) provider-level fallback inside retry adapter (entangles retry and model selection); (C) per-request model routing to different providers (needs multi-provider credentials/config) | Minimal native version delivering the proven failover behavior |

## Capability independence test

> If Project B (pi) disappeared completely, could Project A continue operating the acquired capability?

- C1: **Yes.** Self-contained JS in `src/loop/tool-batch.mjs`; no pi runtime, package, or file.
- C2: **Yes.** Prompts/serializer are local strings in `src/runtime/compaction-format.mjs`.
- C3: **Yes.** Local `FallbackLlmAdapter`; no pi model registry or packages.

All three pass Gate 7. Attribution comments cite pi (MIT) in the three new source files.
