# CAPABILITY_GAP_MATRIX — Project B capabilities vs Project A

Scoring: each criterion 0–5; weights Mission 25%, Benefit 25%, Compatibility 20%, Feasibility 15%,
Maintainability 10%, Independence 5%. Decision bands: 4.0–5.0 ACQUIRE, 3.0–3.9 ADAPT,
2.0–2.9 DEFER, < 2.0 REJECT.

Scores are decision support only; hard constraints (frozen prompt/tool schema, six modules, loop
line gate, zero dependencies) are applied after scoring.

## 1. Classification and weighted score

| Capability | Classification | Mission (25%) | Benefit (25%) | Compat (20%) | Feasibility (15%) | Maint. (10%) | Indep. (5%) | Weighted | Decision |
|---|---|---|---|---|---|---|---|---|---|
| B1 Parallel tool execution | MISSING | 5 | 5 | 5 | 5 | 4 | 5 | **4.90** | ACQUIRE |
| B2 Per-file mutation queue | MISSING (required by B1) | 4 | 4 | 5 | 5 | 5 | 5 | **4.50** | ACQUIRE (with B1) |
| B3 Structured compaction prompts + previous-summary update | INFERIOR (raw JSON prompt; `previousSummary` ignored by adapters) | 5 | 5 | 5 | 5 | 5 | 5 | **5.00** | ACQUIRE |
| B4 Transcript serialization + tool-result cap | INFERIOR (full tool results in summary request) | 5 | 4 | 5 | 5 | 5 | 5 | **4.75** | ACQUIRE (with B3) |
| B5 Cumulative file-op tracking | MISSING | 4 | 4 | 5 | 5 | 5 | 5 | **4.50** | ACQUIRE (with B3) |
| B6 Model failover / virtual model routing | PARTIAL (retry exists, no model switch) | 4 | 5 | 4 | 4 | 4 | 5 | **4.30** | ADAPT (ordered failover chain, not full routing callbacks) |
| B7 Extension system | MISSING (hooks/commands/skill gateway cover part) | 3 | 4 | 3 | 2 | 3 | 4 | **3.15** | DEFER |
| B8 Code execution mode | MISSING | 2 | 4 | 3 | 3 | 3 | 4 | **3.05** | DEFER (changes tool schema → fixture re-record) |
| B9 Session tree + branch summarization | PARTIAL (linear fork-from-prefix) | 3 | 3 | 2 | 3 | 3 | 4 | **2.85** | DEFER |
| B10 Session export (HTML/JSONL) | MISSING | 3 | 3 | 5 | 5 | 5 | 5 | **4.00** | ACQUIRE candidate (deferred to keep run bounded) |
| B11 Project trust | MISSING | 3 | 3 | 3 | 4 | 4 | 5 | **3.35** | DEFER (default change breaks existing project hooks/MCP tests) |
| B12 Truncation helpers | EQUIVALENT (spill-to-disk via `toolResultMaxBytes`) | 2 | 2 | 4 | 5 | 5 | 5 | **3.30** | REJECT (no meaningful gain) |
| B13 Model catalog/custom providers | PARTIAL (`modelPricing`, `--context-window`) | 3 | 3 | 4 | 3 | 3 | 4 | **3.25** | DEFER |
| B14 MCP client extras | EQUIVALENT for core client; OAuth/resources missing | 2 | 2 | 4 | 3 | 4 | 5 | **2.90** | DEFER |
| B15 Skills/prompt templates/themes | EQUIVALENT (skills + `.jjh/commands`; themes UI-only) | 2 | 2 | 5 | 5 | 5 | 5 | **3.50** | REJECT |
| B16 Split-turn compaction | INCOMPATIBLE with jj's segment policy | 2 | 2 | 2 | 2 | 3 | 4 | **2.20** | DEFER |
| B17 RPC/SDK | PARTIAL (headless NDJSON CLI exists) | 3 | 3 | 3 | 2 | 3 | 4 | **2.90** | DEFER |

Notes:
- B10 (session export) scores ACQUIRE but was not selected in this run: the three selected
  capabilities form a coherent reliability/quality set, and scope was bounded per the protocol's
  "minimal sufficient complexity" principle. It is the top recommended next acquisition.
- B12 was classified EQUIVALENT: jj already truncates with spill and a replayable `tool/spill` event;
  adopting pi's line/byte helpers would duplicate that seam.

## 2. Priority calculation (selected candidates)

Priority = (Expected Benefit × Confidence) ÷ (Effort + Maintenance + Integration Risk), each on a
1–5 positive scale (5 = highest benefit/confidence/cost/risk).

| Capability | Benefit | Confidence | Effort | Maintenance | Integration risk | Priority |
|---|---|---|---|---|---|---|
| B3+B4+B5 Structured compaction | 5 | 5 | 2 | 1 | 2 | **25 / 5 = 5.00** |
| B1+B2 Parallel tool batches | 4 | 5 | 3 | 2 | 3 | **20 / 8 = 2.50** |
| B6 Model fallback chain | 4 | 4 | 3 | 2 | 2 | **16 / 7 = 2.29** |

Rationale:
- Compaction: highest benefit, lowest integration risk (event/payload shape additive; no tool schema
  or prompt-template change; adapters already accept a request object). Confidence justified by
  existing compaction tests (`hardening.test.mjs`, `loop.e2e.test.mjs`) providing a regression net.
- Parallel batches: high benefit for read-heavy/process-heavy steps, but the highest integration risk
  because execution order interacts with approvals, jj checkpoints and rollback; confidence comes from
  deterministic fake-tool tests plus the existing rollback/TUI suites.
- Model fallback: production reliability gain; moderate effort because wiring must build per-model
  adapters and keep usage/cost accounting on the answering model.

## 3. Hard constraints check for selected items

| Constraint | B1+B2 | B3+B4+B5 | B6 |
|---|---|---|---|
| Lives inside the six modules | Yes (`src/loop/tool-batch.mjs`, metadata in `src/tools/builtin.mjs`) | Yes (`src/runtime/compaction*.mjs`, `src/llm/adapters/*`) | Yes (`src/llm/fallback.mjs`, `src/runtime/wire.mjs`, `src/runtime/config.mjs`) |
| No new runtime dependency | Yes | Yes | Yes |
| Frozen prompt/tool schema untouched | Yes (`executionMode`/`concurrencyKey` are not in the frozen schema list) | Yes | Yes |
| Loop ≤ 310 lines & four hooks | Yes (`loop.mjs` 169 lines) | Yes | Yes (2 model lookups) |
| Fail-closed config validation | `--tool-concurrency` integer 1..16 | n/a (no new flags) | `fallbackModels` validated; `--max-cost` requires pricing for each fallback |
| Backward compatible with existing logs/fixtures | Yes (fixture replays unmodified) | Yes (summary prompt not in week1 fixture; new event fields additive) | Yes (no fallback configured = old single-adapter path) |

## 4. Rejected / deferred summary

- **Rejected:** B12 (truncation helpers), B15 (skills/templates/themes) — equivalent capability already present.
- **Deferred:** B7 extensions, B8 codemode, B9 session tree, B10 session export, B11 project trust,
  B13 model catalog, B14 MCP extras, B16 split-turn compaction, B17 RPC/SDK.
