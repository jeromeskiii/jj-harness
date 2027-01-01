# jj-harness limitation review

Method: Limitation Elimination & Capability Liberation Protocol v3.0.
Date: 2027-01-01. Revision: `feat/clarity-interactions` @ `e3487e0`, with uncommitted TUI work present (not touched).

```text
RUN_STATUS: PARTIAL   EVIDENCE: LOCAL   CAPABILITY: NOT VERIFIED   READINESS: NOT READY
```

This is a review only. No source was changed. It is not an independent audit of any fix.

## Baseline

- `npm test`: 478 tests, 477 pass, 0 fail, 1 skipped.
- `npm run lint:imports`: 2/2 pass.
- The tests ran on the dirty working tree, not on a clean `e3487e0`.

## Findings, by priority

### L-001 Tool output past 4 KB cannot be read back (Confirmed, Tier A)

- Location: `src/runtime/hooks.mjs`, `afterTool` (`toolResultMaxBytes`, default 4096).
- Observed: the spill file holds the canonical JSON of the result on **one line**. `fs_read` of that file is truncated to 4096 bytes again and spills a new file. `startLine: 2` returns nothing.
- Reproduction: mock run reading a 20 KB one-line file, then reading `.jjh/spill/c1.txt` twice. The tail marker never reached the model.
- Impact: any long `process_exec`, `jj_diff` or MCP output is lost to the model after the first 4 KB. The README says the model reads spills back. A large source file can still be paged with `startLine`/`endLine`; a spill cannot.
- Decision: `COMPLETE`. Spill readable text (real newlines), and give `fs_read` a byte offset/limit so long lines page too.
- Acceptance: a mock run retrieves the tail marker; redaction test still passes.

### L-002 `fs_glob` and `fs_grep` stop at 500 files and report nothing (Confirmed, Tier A)

- Location: `src/runtime/fs-local.mjs`, `glob` (`maxGlobResults = 500`, `visited < 50000`); `grep` searches only the files `glob` returns.
- Observed: 1501 files: `glob **/*` returns 500. `grep NEEDLE` returns `count: 0, truncated: false` although a file contains it.
- Impact: a false negative that looks authoritative. The agent concludes that code does not exist.
- Decision: `RESTRUCTURE`. Let `grep` walk all matching files and cap on matches only. Make `glob` return `truncated`.
- Acceptance: same fixture finds `NEEDLE`; `glob` reports `truncated: true`.

### L-003 `fs_grep` silently skips files over 2 MB (Confirmed, Tier A)

- Location: `fs-local.mjs`, `grep` (`st.size > this.maxReadBytes`).
- Observed: a 2.4 MB file containing the needle returns `count: 0, truncated: false`.
- Decision: `NARROW`. Scan large files by stream, or return `skipped: [paths]`.

### L-004 Large `timeoutMs` kills the command at once (Confirmed, Tier A)

- Location: `process_exec` schema in `src/tools/builtin.mjs` (no `maximum`); `process-local.mjs` `setTimeout`.
- Observed: `timeoutMs: 3000000000` on a 500 ms command gives `timedOut: true`. Node clamps the overflow to 1 ms.
- Decision: `NARROW`. Add a schema `maximum` (at most 2147483647).

### L-005 Subagent cleanup failures are ignored (Confirmed by reading, not reproduced, Tier A)

- Location: `src/runtime/subagents.mjs`, `workspace forget` and `abandon` calls.
- Observed: the `jj()` helper returns an exit code and does not throw on failure. The callers ignore the result, and `.catch(() => {})` hides spawn errors.
- Impact: the README promises zero leaked workspaces and abandoned failed work. Nothing verifies either.
- Decision: `COMPLETE`. Check `exitCode` and report leftovers in the `task` result.

### L-006 Read and glob caps have no user setting (Confirmed, Tier B)

- `maxGlobResults` is never passed by `wire.mjs`. `maxReadBytes` is accepted by `config.mjs` but has no CLI flag or env var. `fs_edit` refuses files over 2 MB.
- Decision: `CONFIGURE`, after L-002.

### L-007 README drift (Confirmed, Tier A)

- `loop.mjs` is described as "~170 lines" and as "307 lines". It has 169.

## Preserved

| Restriction | Why it stays |
|---|---|
| Unattended runs deny write and process calls | Fail-closed approval default; documented |
| `jj_git_push` always asks | Remote mutation |
| `jj_rebase` rejects whole-repo revsets | Prevents broad history rewrite |
| 8 subagents per call, concurrency 1-16 | Bounds cost and process count |
| 1 MB cap per process output stream | Memory bound; truncation is flagged |

The `--sandbox local` allowlist includes `node`, so it is not a containment boundary. The README already says so. Use `seatbelt` or `docker` for untrusted input.

## Not covered

`tui.mjs` and `main.mjs` internals, LLM adapters, compaction, MCP client, session retention, and the `mcp-server/` package. Docker and seatbelt behaviour were exercised only by the existing tests. No live provider call was made.

## Suggested order

L-001, then L-002 with L-003, then L-004 and L-005. Rollback for each is a revert of that commit.

## Status update (2027-01-01)

This section records later state. The findings above are unchanged, as a historical record.

| ID | Status | Where |
|---|---|---|
| L-001 | Fixed, pending review | PR #109, commit `9487fb8` |
| L-002 | Fixed, pending review | PR #109, commit `9487fb8` |
| L-003 | Fixed, pending review | PR #109, commit `9487fb8` |
| L-004 | Fixed, pending review | PR #109, commit `9487fb8` |
| L-005 | Fixed, pending review | PR #109, commit `9487fb8` |
| L-006 | Fixed, pending review | PR #109, commit `9487fb8` |
| L-007 | Fixed, pending review | PR #109, commit `9487fb8` |

No finding is `READY` until PR #109 is reviewed and merged. The review was self-run, so it is not an independent audit.
