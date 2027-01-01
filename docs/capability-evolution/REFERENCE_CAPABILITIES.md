# REFERENCE_CAPABILITIES — Project B: pi coding-agent harness

Reference checkout: `/Users/ohmskiii/pi` (pi-monorepo), commit
`3ae0194a72af8033049b6b9afded174d718f1086` (2027-01-01), **MIT License, Copyright (c) 2026 Earendil Inc.**
License compatibility with jj-harness (MIT): reuse permitted with attribution; all three
implementations below are original JavaScript reconstructions of behavior with attribution noted in
source headers.

Evidence levels used: **VERIFIED** (executable behavior/tests observed), **IMPLEMENTED** (present in
source, not independently executed here), **DOCUMENTED** (docs only), **INFERRED**, **UNKNOWN**.
No pi test suite was executed in this run (pi is TypeScript/workspace-built); pi evidence below is
source-level **IMPLEMENTED** unless stated, plus **DOCUMENTED** where docs were read.

## 1. Functional decomposition (capability-level)

| # | Capability | Purpose / observable behavior | pi source (evidence) | Level | Relevance to jj-harness |
|---|---|---|---|---|---|
| B1 | Parallel tool-call execution with deterministic ordering | A batch of tool calls from one assistant message is gated in source order, allowed calls execute concurrently, results are emitted/persisted in assistant source order; `executionMode: 'sequential'` on any tool in the batch forces the batch sequential | `packages/agent/src/agent-loop.ts` (`executeToolCalls`, `executeToolCallsParallel`, `executeToolCallsSequential`, lines ~515-670); `packages/agent/src/types.ts` (`executionMode`) | IMPLEMENTED | Direct — jj-harness loop is strictly sequential |
| B2 | Per-file mutation queue | Concurrent mutations to the same file serialize in request order while different files stay parallel | `packages/coding-agent/src/core/tools/file-mutation-queue.ts` (`withFileMutationQueue`, `withFileMutationQueues`) | IMPLEMENTED | Needed to make B1 safe for `fs_write`/`fs_edit` |
| B3 | Structured compaction summary prompts | Summaries follow an exact checkpoint format (Goal / Constraints & Preferences / Progress / Key Decisions / Next Steps / Critical Context); repeat compactions use an update prompt carrying `<previous-summary>` | `packages/coding-agent/src/core/compaction/compaction.ts` (`SUMMARIZATION_PROMPT`, `UPDATE_SUMMARIZATION_PROMPT`, `generateSummary`); `docs/compaction.md` | IMPLEMENTED + DOCUMENTED | Direct — jj sends raw JSON and ignores `previousSummary` in live adapters |
| B4 | Transcript serialization and tool-result truncation for summaries | Summarizer receives a plain-text transcript (`serializeConversation`) with each tool result capped (2000 chars, marker); thinking blocks omitted | `packages/coding-agent/src/core/compaction/utils.ts` (`serializeConversation`, `truncateForSummary`, `TOOL_RESULT_MAX_CHARS`, `SUMMARIZATION_SYSTEM_PROMPT`) | IMPLEMENTED | Direct — keeps summary requests inside the model window |
| B5 | Cumulative file-operation tracking across compactions | Read/written/edited files tracked cumulatively; summary carries `<read-files>` (read-only, sorted) and `<modified-files>` (written ∪ edited, sorted) | `packages/coding-agent/src/core/compaction/utils.ts` (`createFileOps`, `extractFileOpsFromMessage`, `computeFileLists`, `formatFileOperations`) | IMPLEMENTED | Direct — jj loses this context when messages drop |
| B6 | Virtual model routing / model switch on retry | A selectable model routes each request to a physical model; retries may route to a different physical model than the failed one; the routed model is recorded and used for context/cost accounting | `packages/coding-agent/docs/virtual-models.md`, `packages/coding-agent/src/core/model-runtime.ts` | DOCUMENTED + IMPLEMENTED | Partial — jj runs one model per session; no failover |
| B7 | Extension system | TypeScript extensions register tools, commands, event handlers, UI hooks | `packages/coding-agent/docs/extensions.md`, `src/extensions/` | DOCUMENTED + IMPLEMENTED | Candidate — overlaps jj hooks/commands/skill gateway; large surface |
| B8 | Code execution mode (codemode) | Model writes a script that calls tools programmatically; nested tool calls recorded on the script result | `packages/coding-agent/docs/codemode.md`, `packages/codemode/`, `src/core/nested-tool-calls.ts` | DOCUMENTED + IMPLEMENTED | Candidate — new tool schema, fixture churn |
| B9 | Session tree, branching, branch summarization | Sessions form a tree; `/tree` navigates; branch switches summarize abandoned branches | `docs/compaction.md`, `docs/sessions.md`, `src/core/compaction/branch-summarization.ts` | DOCUMENTED + IMPLEMENTED | Candidate — jj has linear fork-from-prefix; conflicts with D1 log model |
| B10 | Session export (HTML / JSONL) | `/export [path]` writes an HTML (default) or JSONL transcript | `docs/sessions.md`, `docs/slash-commands.md`, `BUILTIN_SLASH_COMMANDS` | DOCUMENTED + IMPLEMENTED | Candidate — jj has validate/scrub but no transcript export |
| B11 | Project trust | Untrusted projects cannot auto-run project-local extensions/hooks until trusted | `docs/security.md`, `src/core/project-trust.ts` | DOCUMENTED + IMPLEMENTED | Candidate — changes default behavior of existing `.jjh/hooks.json` tests |
| B12 | Tool output truncation helpers | Line/byte limits (2000 lines / 50 KB), head/tail helpers, full output file | `src/core/tools/truncate.ts` | IMPLEMENTED | Low — jj already spills at `toolResultMaxBytes` |
| B13 | Model catalog & custom providers | Catalog metadata (context window, vision, reasoning, pricing) and custom endpoint config | `docs/models.md`, `docs/models-configuration.md`, `packages/ai/` | DOCUMENTED + IMPLEMENTED | Candidate — overlaps jj `modelPricing`/`--context-window` |
| B14 | MCP client (stdio, OAuth, resources) | stdio servers, OAuth auth, tool exposure filters, resources | `docs/mcp.md`, `packages/mcp/` | DOCUMENTED + IMPLEMENTED | Equivalent — jj has stdio MCP client + filters |
| B15 | Skills, prompt templates, themes | SKILL.md index, `/` templates, themes | `docs/skills.md`, `docs/prompt-templates.md`, `docs/themes.md` | DOCUMENTED | Equivalent — jj has skills index + `.jjh/commands` (themes are UI-only) |
| B16 | Compaction split-turn handling / token cut points | Walks backwards to `keepRecentTokens`; split user-message spans summarized in two passes | `docs/compaction.md`, `compaction.ts` | DOCUMENTED + IMPLEMENTED | Not directly applicable — jj compacts at turn/API-round segments by segment policy |
| B17 | RPC mode / SDK | JSON RPC control channel and TypeScript SDK | `docs/rpc.md`, `docs/sdk.md`, `src/rpc-entry.ts` | DOCUMENTED + IMPLEMENTED | Candidate — jj CLI is headless NDJSON already |

## 2. Behavioral reconstruction of selected capabilities

### B1 + B2 — parallel tool calls and file mutation queue

Execution path (pi): `agent-loop.ts::executeToolCalls` inspects the batch; if
`config.toolExecution === "sequential"` or **any** call targets a tool with
`executionMode === "sequential"`, it runs `executeToolCallsSequential` (gate → execute → finalize per
call). Otherwise `executeToolCallsParallel` **preflights every call sequentially** (validation,
`beforeToolCall`, immediate error results), then runs all prepared calls through `Promise.all`, and
finally emits tool-result messages in assistant source order. Prep failures do not block siblings.
`file-mutation-queue.ts` serializes same-file mutations by canonical path (realpath when the file
exists, lexical resolve otherwise) using a promise chain; independent files stay parallel.

Native jj-harness implications: gates must stay source-ordered (permission prompts, jj snapshots, arg
repair), results must be logged in source order, and jj's per-mutation checkpoint capture requires
that a mutating batch stays ordered when rollback flags are on (a native constraint discovered from
the existing `rollbackScope=mutation` tests).

### B3 + B4 + B5 — structured iterative compaction

Execution path (pi): `generateSummary` serializes messages into a text transcript (tool results
truncated to 2000 chars, thinking omitted), uses `SUMMARIZATION_PROMPT` on first compaction and
`UPDATE_SUMMARIZATION_PROMPT` plus `<previous-summary>` on later ones, and appends cumulative
`<read-files>`/`<modified-files>` derived from tool calls (`extractFileOpsFromMessage`,
`computeFileLists`) to the summary. `docs/compaction.md` documents the compaction entry and kept
boundary semantics.

Native jj-harness adaptation: keep jj's segment-retention policy (`retainedIndices`, pinned blocks,
open pairs) and payload snapshots; replace the summarize request body with a deterministic
transcript prompt; derive cumulative file ops from the append-only session log (`tool/call` events)
plus derived assistant tool calls (covers forks); include file lists in the `<compaction_summary>`
message; record format/files/prompt hash on the compaction event.

### B6 — model fallback chain (from virtual model routing)

pi's virtual model selects a physical model per request and may route `reason: "retry"` to a
different model than the failed one (`docs/virtual-models.md`); the dispatched physical model is
recorded on the assistant message so usage/cost follow the model that answered.

Native jj-harness adaptation (no extension system needed): an ordered, config-declared model chain
for live providers (`--fallback-model` / `JJH_FALLBACK_MODELS` / `fallbackModels`). Each model keeps
its own `RetryingLlmAdapter` budget; after a model-specific failure (rate limit, server, stream drop,
invalid request) the next model serves the request and stays active for later requests
(`llm/fallback` event). `cache/usage` records the answering model so cost accounting stays correct.

## 3. Capability separation for selected items

| Capability | Functional behavior (acquired) | pi implementation mechanism (not acquired) | pi infrastructure assumptions (not acquired) |
|---|---|---|---|
| B1/B2 | Ordered gates, concurrent execution, source-ordered results, sequential override, same-file serialization | TypeScript `AgentTool`, `Promise.all` map of thunks, `realpath` keyed Map promise chains | Monorepo packages, TS build, pi agent context/event sink |
| B3/B4/B5 | Structured create/update summary prompts, transcript serialization with truncation, cumulative file lists | pi `AgentMessage` block content, `contentText`, compaction entry IDs, branch tree | pi session tree, `firstKeptEntryId` cut-point algorithm |
| B6 | Ordered model failover with sticky selection and correct usage accounting | pi `ModelRegistry`, virtual model `route()` callbacks, thinking levels | pi provider/auth layer, extension registration, model catalog |

## 4. License and reuse constraints

- pi is MIT (`/Users/ohmskiii/pi/LICENSE`, "Copyright (c) 2026 Earendil Inc.").
- jj-harness is MIT. Attribution for adapted prompt wording/serialization is recorded in
  `src/runtime/compaction-format.mjs` and `src/loop/tool-batch.mjs` header comments.
- No pi code is vendored; pi is not a runtime dependency.

## 5. Unresolved questions in the reference

- pi's split-turn compaction and `firstKeptEntryId` semantics (B16) were read but not acquired; jj's
  event-sourced segment model differs and needs its own analysis if that path is ever pursued.
- pi's parallel scheduler has no bounded concurrency knob in the read path (unbounded `Promise.all`);
  jj adds `--tool-concurrency` (default 4) as a native safety/performance choice.
