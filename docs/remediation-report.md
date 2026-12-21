# Remediation report — FIND-1 / FIND-2 (2026-12-18)

## Findings

| ID | Severity | Status | Notes |
|----|----------|--------|-------|
| FIND-1 | Medium | Fixed | Non-TTY CLI approval threw on undefined `io.stdin`; now forwards `io` and uses `io?.stdin?.isTTY`, with regression test |
| FIND-2 | Low | Fixed | Documented session-log vs LLM-fixture paths for `validate`/`scrub`; acceptance table + remaining risks in README |

## Acceptance (step 1)

All checklist commands passed outside a restricted filesystem sandbox. See README **Validation (2026-12-18)**.

- `npm test` → 37/37
- `npm run lint:imports` → pass
- Replay / smoke / tools / session validate+scrub / mock record+replay → pass

## Workspace cleanup

Removed (generated / ephemeral):

- `scrubbed.jsonl` (repo root) — retention scrub output from validation
- `/tmp/demo/**` — replay workspace (`hello.txt`, local `script.json`, local scrub/record copies)

Kept (reproducibility / investigation):

| Path | Why |
|------|-----|
| `fixtures/week1-hello.jsonl` | Golden Week-1/2 replay fixture |
| `fixtures/x.jsonl` | Record/replay smoke fixture |
| `scripts/record-fixtures.mjs`, `scripts/smoke.mjs` | Re-record and live smoke gates |
| `test/**` | Acceptance + FIND-1 regression |
| `README.md` | Validation evidence, how to re-verify, remaining risks |
| `docs/remediation-report.md` | This report |
| `.env.local` (gitignored) | Local API key only; never committed |

Live session JSONL under `~/.jjh/sessions/` was left in place for local investigation and is not part of the git tree (gitignored via `.jjh/` pattern intent / outside repo).

## Secret scan

Staged/committed tree: no live credentials. Intentional fake `sk-…` strings remain only in redaction unit tests; docs use `JJH_API_KEY=…` placeholders.

## Follow-up (2026-12-19)

The 2026-12-18 measurements above are unchanged. A later live jj-status demo against `/Users/ohmskiii/Builds/ProjectBuilds/jj` failed because that tree has no `.jj`. README **Validation (2026-12-19)** records the colocated workspace fix at `/Users/ohmskiii/Builds/Harnesses/demos/jj-demo`.
