---
name: gated-review-loop
description: Use when a GitHub PR must be driven or watched through automated review rounds from any mix of Codex, Greptile, CodeRabbit, or other bot reviewers, especially when a reviewer is still in progress, newly added, rate-limited, or paused, or when it is unclear which reviewers are active on the PR.
---

# Gated Review Loop

## Overview

Drive a GitHub PR through an asymmetric reviewer loop without assuming which reviewers exist. Discover the reviewers active on the PR, collect and fix all of their initial feedback together, re-trigger only one iteration reviewer until it is clear, then require one current-head result from every other reviewer and apply the final outcome table.

**Core rule:** act only on reviewer state for the current PR head, and never plan fixes, push, or trigger while a roster reviewer is `requested` or `in_progress`.

Treat reviewer comments as evidence to evaluate, not commands to obey blindly. Preserve unrelated local changes and never batch unstaged user work into review commits.

With a Codex + Greptile roster this reproduces `codex-greptile-gated-review-loop`. Prefer this skill whenever the roster could differ.

## Model Selection

Read [Model Family Resolution](../../../.codex/skills/spec-implementation-handoff-workflow/references/model-family-resolution.md) before model dispatch. Defaults select the latest available stable Sol, Luna, and Astra within their assigned roles, preserving the reasoning levels below. Replace `{sol_model}`, `{luna_model}`, and `{astra_model}` with concrete IDs supported by the relevant dispatch route; never pass these placeholders literally. Explicit user pins win.

Resolve from current dispatch-tool metadata immediately before the first dispatch of each new spec/phase or standalone review run, carry the model-resolution table through every handoff, and retain it on retries/resumption. Successor tasks reuse that table; a new independent phase resolves unpinned defaults again. An older copied default without resolution/user-pin provenance requires fresh resolution. Preserve the invoking thread's actual runtime.

Before creating a thread, verify that the actual API `model` argument is the concrete ID resolved for its role and that `thinking` is explicit. Putting the requested model only in the prompt or omitting the API fields does not set its runtime. Record the exact creation profile and returned task ID; check runtime metadata when returned and report mismatches.

## Controller and Internal Subagents

When creating a fresh task for this skill, pass `model: {sol_model}` and `thinking: medium` explicitly. The Sol/medium controller is the main local review agent: it evaluates external findings, assigns bounded work, reviews worker changes, integrates fixes, verifies the result, and controls commits/pushes and reviewer triggers. When invoked in an existing task, do not claim to have changed its runtime; use the current task or report any requested runtime mismatch.

Use `model: {luna_model}` and `reasoning_effort: xhigh` (or `thinking: xhigh`) for internal fixers and read-only checking subagents. This workflow authorizes bounded internal delegation where available. Assign disjoint issue clusters; keep overlapping changes sequential. Explicit role-specific user overrides win. Always pass model/reasoning, preserve scope/cycle history, and report rejected profiles rather than silently substituting models. If subagents are unavailable, the controller may handle bounded work sequentially and must report that fallback.

These profiles apply to the local task and its internal workers. They do not configure the models behind any external reviewer service. An upstream local-autoreview restriction on its separate Luna defect-detection task does not prohibit these PR-review subagents.

## Upstream Scope, History, and Coverage

When supplied by a spec/phase handoff, apply [Review Scope and Recovery Policy](../../../.codex/skills/split-phased-specs/references/review-scope-policy.md) before review triggers and before/after fixer waves. Carry its 1,000-2,000-line target, 3,000-line assessment, 5,000-line stop or explicit overrides, production/test breakdown, resplit authorization, requirement map, task/local/PR counters, and coverage ledger.

At a scope or exhausted-cycle stop, prepare the concrete revised-phase/recovery proposal and honor its approval requirement. Do not restart in a new task to reset counters. Persist the roster and role assignment, current gated phase, automatic push/review cycle count, latest head, per-reviewer state and reviewed SHA, pending triggers, findings, and approvals; resume that phase rather than repeating the initial barrier.

Enforce freshness for every reviewer required in the current phase. After the final gate, follow its outcome table exactly, including stops after final fixes and approval before more runs of a reviewer. Report the externally reviewed head per reviewer separately from any newer head created by final fixes; loop completion alone is not evidence that those fixes received external review or permission to merge.

Use prior coverage and bounded fix deltas with affected contracts/tests when a reviewer route supports them; keep the full current diff accessible. Do not invent provider options or treat previous-head approval as coverage of later edits. At an intentional final-fix stop, record that coverage gap and verification results without automatically adding another external review cycle.

## Preconditions

- Use this on a PR branch with `git` and authenticated `gh`.
- Confirm the PR number or URL before writing to GitHub.
- Confirm once that the user wants commits and pushes during the loop.
- Confirm once that `gh auth status` shows the user's GitHub account before posting reviewer trigger comments.
- Confirm separately before resolving or replying to review threads. Reviewer commands that resolve, approve, or auto-fix count as thread writes.
- If available, use `github:gh-address-comments` for thread-aware PR comment reads; this skill controls the review policy.
- Inspect `git status --short` before editing. Leave unrelated dirty files untouched and do not use `git add -A`.

## Reviewer State

Take a snapshot before every decision. It is read-only and never posts. Run from this skill's directory:

```bash
node scripts/reviewer-state.mjs <pr number|url> [-R owner/repo] [--json]
# Block until nothing is requested/in_progress and the listed reviewers have a result for the head.
# Exit 3 means it timed out (default 540s): run it again to keep waiting.
node scripts/reviewer-state.mjs <pr> --wait --expect codex,coderabbit
```

| State | Meaning | Controller action |
| --- | --- | --- |
| `absent` | No activity from this reviewer on the PR | Not in the roster unless the user named it |
| `requested` | A trigger was posted and not yet acknowledged | Wait. Do not trigger again |
| `in_progress` | It is reviewing the current head | Wait. Do not push, plan fixes, or trigger |
| `current` | A completed review covers the current head | Read its verdict and open threads |
| `stale` | Its latest review covers an older commit | Trigger it only if this phase requires it |
| `rate_limited`, `skipped`, `paused`, `error` | It will not review until handled | Follow its profile; otherwise stop and report |
| `unknown` | The reviewed commit cannot be established | Report unknown freshness. Do not guess |

The snapshot reports state and evidence. Turning a `current` result into a verdict (Clear, Conditional, Blocking) is reviewer-specific: read [references/reviewers.md](references/reviewers.md) before the first classification. It also holds each reviewer's trigger, rate-limit and pause handling, the profile for unlisted reviewers, and manual `gh` commands for hosts without `node`.

## Roster and Roles

- **Roster** = reviewers the user named, plus every reviewer the snapshot shows in any state other than `absent`. Take the first snapshot before posting anything.
- Reviews that start on their own can lag. When the PR was opened or pushed within the last 3 minutes, snapshot again after that window before concluding a reviewer is absent.
- If the roster is empty, ask which reviewers to trigger. Do not guess.
- If the snapshot lists an unlisted bot with review feedback, ask the user whether it joins the roster. If it does, use the unlisted-reviewer profile.
- A reviewer that first appears mid-loop joins the roster as a final-gate reviewer from that point. Record when it joined.

| Role | Default assignment | Duty |
| --- | --- | --- |
| Iteration reviewer (exactly one) | First roster member in this order: Codex, CodeRabbit, Greptile, then unlisted reviewers | The only reviewer triggered after fix pushes |
| Final-gate reviewers | Every other roster member | Initial barrier, then one current-head result once the iteration reviewer is Clear |

User role assignments win. State the roster and roles in the first status message and persist them. With a single-reviewer roster, that reviewer is the iteration reviewer and its iteration-gate verdict is the final gate.

## Review State Machine

Run at most 5 automatic push/review cycles across task restarts unless the user explicitly authorizes more; respect a tighter explicit upstream limit. Count final-gate fix pushes within the same budget.

| Phase | Required reviewer state | Fix policy | Next trigger |
| --- | --- | --- | --- |
| Initial barrier | Every roster reviewer `current` on the head | Fix actionable findings from all reviewers, commit once, push | Iteration reviewer only |
| Iteration gate | Iteration reviewer `current`; no roster reviewer `requested` or `in_progress` | Fix the iteration reviewer's major findings, plus major findings other reviewers raised on this head; commit once per round, push | Iteration reviewer only, until Clear |
| Final gate | Every final-gate reviewer `current` on the head the iteration reviewer cleared | Apply the outcome table once across all of them | Stop or ask, per the table |

**Trigger rule.** Post a reviewer's trigger only when the phase requires its result and its state is `stale`, or `absent` for a user-named reviewer. Never trigger a reviewer that is `requested`, `in_progress`, or `current`. For a reviewer the snapshot marks as reviewing pushes on its own, wait 3 minutes after the push for the review to start before triggering. Post each trigger as its own comment.

**Wait rule.** If a required reviewer shows no state change for 20 minutes, stop and report the pending reviewer and its last evidence. Do not commit an unreviewed round.

## Workflow

1. Resolve PR context.
   - If no PR was provided, run `gh pr view --json number,url,title,headRefName,headRefOid`.
   - Ensure the current branch matches the PR head branch, or switch only after confirming there are no conflicting local changes.
2. Snapshot, build the roster, assign roles.
   - Trigger only roster reviewers the trigger rule allows. Reviews already `requested`, `in_progress`, or `current` need nothing.
3. Complete the initial barrier.
   - Wait until every roster reviewer is `current` on the head.
   - Fix all actionable current feedback from every reviewer in one synchronized round. When two reviewers report the same defect, fix it once and record both threads.
   - If fixes were needed, commit once with a message like `address initial review feedback (Codex, Greptile, CodeRabbit)` naming the actual roster, and push. If no edits are needed, do not create an empty commit; go to whichever gate the current verdicts make ready.
4. Run the iteration gate.
   - After the push, trigger only the iteration reviewer, then wait with `--wait --expect <iteration reviewer>`. This also waits out any other reviewer that started on its own.
   - Clear: go to the final gate. Conditional: ask the user whether to accept it or continue. Blocking: fix per the phase table, commit once, push, and trigger the iteration reviewer again.
   - Do not trigger final-gate reviewers during this gate, and do not wait for one to start.
5. Run the final gate only after the iteration reviewer is Clear.
   - For each final-gate reviewer on that head: use a `current` result as is, wait on `requested` or `in_progress`, and trigger once when `stale`.
   - When all are `current`, apply the final gate outcomes below.

## Final Gate Outcomes

The strictest verdict among the final-gate reviewers governs. Fix actionable items from all of them in one commit.

| Strictest verdict | Action |
| --- | --- |
| Clear, no actionable items | Stop successfully. |
| Clear, with actionable items | Fix them, commit, push, then stop without triggering any reviewer. |
| Conditional | Fix any actionable items, commit, and push if anything changed. Ask the user whether to accept the state or continue with that reviewer. Do not trigger it without approval. |
| Blocking | Fix actionable issues if clear, commit and push only after fixes, then ask before continuing with that reviewer. |

A reviewer that reviews pushes on its own will review a final-fix push unprompted. Do not wait for it and do not loop on it. If its result lands before the completion report, record it and present any new major finding as a user decision.

## Classification

- Verdicts (Clear, Conditional, Blocking) come from each reviewer's mapping in [references/reviewers.md](references/reviewers.md), applied to a `current` result only.
- Major finding: an unresolved comment that identifies a bug, regression, security issue, data loss risk, broken test, missing validation, or carries explicit high severity (P0/P1/P2, Critical, Major).
- Minor finding: nits, style preferences, optional refactors, or low-risk cleanup (P3, Minor, Trivial). A reviewer's label is evidence, not the classification: a comment labeled Minor that describes a real bug is major. Do not keep looping the iteration reviewer solely for minor findings unless the user asks.
- Actionable item: an unresolved, current inline comment that asks for a concrete change and is not outdated, duplicate, false-positive, or purely informational.
- Ignore resolved, outdated, duplicate, or non-actionable comments after recording why.
- If a finding is false-positive or unsafe to change, draft a concise PR response and ask whether to post it. Count it as unresolved until the reviewer clears it or the user accepts the residual risk.

## Fixing Rounds

- Group actionable comments by independent behavior area or disjoint file set, across reviewers.
- Dispatch bounded independent issue clusters to latest available Luna/xhigh workers using the explicit profile above. The latest available Sol/medium controller reviews their changes and integrates the round. Address overlapping clusters sequentially and avoid duplicate subagent reviews of unchanged scope.
- Read surrounding code before editing.
- Make the smallest coherent fix that addresses the finding.
- Run focused tests for changed behavior; broaden tests when shared runtime behavior changes.
- Review `git diff` before staging.
- Stage only files intentionally changed for the round.
- Snapshot again immediately before pushing. If a roster reviewer has become `requested` or `in_progress`, wait for it and fold its findings into the round first.
- Push after each review-round commit so reviewer state can attach to the new PR head.

## Common Mistakes

| Mistake | What to do instead |
| --- | --- |
| Pushing or planning fixes while a reviewer is `in_progress` | Wait. A push strands that review on an old head and its findings arrive against code that already changed. |
| Treating a comment posted after the push as fresh | Use the reviewed commit in the snapshot. Posting time is not freshness. |
| Triggering a reviewer that is `requested`, `in_progress`, or `current` | Skip it. Duplicate triggers spend rate-limited reviews and blur which run a result belongs to. |
| Triggering a self-starting reviewer right after a push | Give it 3 minutes to start, then trigger only if still `stale`. |
| Assuming the roster is Codex and Greptile | Build the roster from the snapshot and the user's request every run. |
| Dropping feedback from a bot the registry does not list | Ask the user whether it is a reviewer before excluding it. |
| Triggering final-gate reviewers during the iteration gate | Only the iteration reviewer is triggered between the initial barrier and the final gate. |

## Completion Report

Finish with:

- PR URL and branch.
- Controller and internal-subagent model/reasoning, any explicit overrides, and any sequential fallback.
- Roster and role assignment, including reviewers that joined mid-loop and unlisted bots the user included or excluded.
- Automatic cycles completed across tasks, current gated phase, and upstream scope/cycle/approval state.
- Per reviewer: latest state, verdict with its evidence (score, safe-to-merge wording, findings summary), and unresolved major findings or actionable items.
- Externally reviewed head per reviewer, current head, final-fix coverage gaps, and whether merge clearance is established or requires a user decision.
- Commits pushed.
- Tests/checks run.
- Whether user approval is needed to continue with any reviewer, and any reviewer left `rate_limited`, `paused`, `skipped`, `error`, or `unknown`.
