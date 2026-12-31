# Reviewer Profiles

Signals below were observed on live GitHub PRs in December 2026 and, for CodeRabbit commands, limits, and skip rules, taken from its documentation. Reviewer services change their markup. When the snapshot reports `unknown`, or the PR contradicts this file, trust the PR, report the mismatch, and do not guess.

Verdicts apply only to a result that is `current` for the head.

| Verdict | Meaning |
| --- | --- |
| Clear | The reviewer has no unresolved major finding on the current head. Minor actionable items may remain. |
| Conditional | The reviewer says the PR can merge but withholds its top rating. Needs a user decision. |
| Blocking | The reviewer reports an unresolved major finding, rates the PR unsafe, or requests changes. |

## Codex

- **Identity:** `chatgpt-codex-connector[bot]`. No check run.
- **Trigger:** `@codex review`.
- **Starts on its own:** when a PR is opened for review or a draft is marked ready. Not on later pushes.
- **In progress:** 👀 reaction from the bot; the state comment shows a status other than `completed`.
- **Completed and reviewed commit:** one summary comment, edited in place, carries `<!-- codex-review-state:v1 {...} -->` with `code_review.commit_sha`, `status`, `has_any_findings`, and `has_unresolved_findings`. Each run also leaves a receipt naming `Reviewed commit:`: either a comment `Codex Review: Didn't find any major issues` or a PR review titled `Codex Review` with inline comments badged P0 to P3. It adds 👍 to the PR when clean.
- **Verdict:** Clear when the state is `completed` on the head with `has_unresolved_findings: false`, or only minor findings (P3, nits) remain. Blocking when an unresolved major finding (P0, P1, P2, or a bug-class finding) remains. Codex has no Conditional.

## Greptile

- **Identity:** `greptile-apps[bot]`; check run `Greptile Review`.
- **Trigger:** `@greptile`. The bot reacts 👀 to the trigger comment.
- **Starts on its own:** on PR open, per repository settings. It did not re-review later pushes in observed runs, so a new head is `stale` until triggered.
- **In progress:** check run `in_progress` on the head.
- **Completed and reviewed commit:** the check run on the head completes with a summary such as `110 files reviewed, 0 comments added`. One summary comment (`<!-- greptile_summary -->`), edited in place, carries `Confidence Score: N/5`, the merge wording, and a findings list. Inline comments carry P-badges.
- **Freshness trap:** a clean re-review posts no new PR review, so the latest PR review can name an older commit while the head is fully reviewed. Trust the check run on the head. If the snapshot warns that the summary predates the head review, the score describes an older commit: wait and snapshot again.
- **Verdict:** Clear at `5/5`. Conditional at `4/5` with safe-to-merge wording. Blocking below `4/5`, when the wording is not safe to merge, or when it requests changes. Actionable items are its unresolved, current inline comments.

## CodeRabbit

- **Identity:** `coderabbitai[bot]`; check run `CodeRabbit`.
- **Trigger:** `@coderabbitai review` reviews commits pushed since its last review. Commands must start a line.
- **Starts on its own:** on PR open and on every push (incremental). It is the reason for the 3-minute rule: after a push, expect it to start without a trigger.
- **In progress:** check run `in_progress` titled `Review in progress`; its summary comment, edited in place, contains `review in progress by coderabbit.ai` and names the commit range (`between <base> and <head>`). Large PRs can take well over 10 minutes.
- **Completed and reviewed commit:** the check run on the head completes (title `Finished`), and a PR review whose `commit_id` is the head is posted, opening with `N actionable comments inline` and a severity tally. Each inline comment opens with a label line: severity (Critical, Major, Minor, Trivial), category, effort. The summary comment may add a `final_review_risk_coverage` marker naming the covered commit and a `Merge Risk` label.
- **Incomplete coverage:** a check summary of `Review completed with incomplete coverage` means the head was reviewed but not all of it. Use the result and record the limitation in the completion report.
- **Will not review:**
  - `rate_limited`: it posts a rate-limit notice and a passing check titled `Review rate limited`. Limits are per developer per hour and depend on the plan. If the notice states a wait under 20 minutes, wait once, then post `@coderabbitai review`. Otherwise stop and report.
  - `paused`: by default it pauses automatic reviews after 5 reviewed commits on a PR, and `@coderabbitai pause` does the same. A pause notice can arrive together with its last review, so a reviewer can be `current` now and `paused` after the next push. When the phase requires its result, post `@coderabbitai resume`, which restarts reviews and reviews the commits pushed while paused.
  - `skipped`: drafts, title or label filters, ignored authors, disabled automatic reviews, and non-default base branches are skipped by configuration. Report the reason; do not work around it.
- **Verdict:** Clear when the head review has no unresolved Critical or Major finding and any `Merge Risk` label reads Low; Minor and Trivial comments are actionable items. Conditional when no Critical or Major finding remains but the `Merge Risk` label is above Low. Blocking when an unresolved Critical or Major finding remains or its review state is `CHANGES_REQUESTED`.
- **Commands that need user approval:** `@coderabbitai full review` (re-reviews every file and spends a rate-limited review), and `resolve`, `approve`, `autofix`, `fix comments`, which write to threads or the branch.

## Unlisted Reviewers

A bot the snapshot reports under "unlisted bots with review feedback" joins the roster only after the user confirms it is a reviewer. The snapshot lists its latest review and its open threads.

- **Trigger:** ask the user for the trigger phrase. Without one, the reviewer cannot be re-triggered: use whatever current-head result it produces on its own and report the limitation.
- **Freshness:** a PR review whose `commit_id` equals the head, or a completed check run from its app on the head. Otherwise report `unknown`.
- **Verdict:** Clear when its head review leaves no unresolved major finding or its review state is `APPROVED`. Blocking on `CHANGES_REQUESTED` or an unresolved major finding. No Conditional unless the user defines one.

To make a reviewer permanent, add an entry to `scripts/reviewers.json`:

| Field | Purpose |
| --- | --- |
| `id`, `name` | Identifier for `--expect`, and display name |
| `login` | Case-insensitive regex matched against comment, review, and thread authors (without `[bot]`) |
| `app` | Regex matched against the check run's app slug |
| `trigger` | Comment body that requests a review |
| `triggerMatch` | Regex that recognizes a posted trigger comment, so the snapshot can report `requested` |
| `autoOnPush` | `true` when it reviews new pushes without a trigger |

Check runs, PR reviews, reactions, and trigger comments are read generically. A reviewer needs a parser in `scripts/reviewer-state.mjs` only when its freshness or verdict lives in comment markup.

## Manual Commands

Use these when `node` is unavailable. Establish the reviewed commit per the profile above before treating any result as current.

```bash
gh pr view {number} --json number,url,headRefName,headRefOid,isDraft,state
gh api repos/{owner}/{repo}/issues/{number}/comments --paginate      # summary comments, triggers
gh api repos/{owner}/{repo}/pulls/{number}/reviews --paginate        # commit_id = reviewed commit
gh api repos/{owner}/{repo}/commits/{head_sha}/check-runs            # in_progress / completed per app
gh api repos/{owner}/{repo}/issues/{number}/reactions                # bot 👀 / 👍 on the PR
```

Review threads need GraphQL, because the REST comment APIs lose `isResolved` and `isOutdated`:

```bash
gh api graphql -f owner={owner} -f repo={repo} -F number={number} -f query='
query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id isResolved isOutdated path line
          comments(first: 20) { nodes { author { login } body createdAt url originalCommit { oid } } }
        }
      }
    }
  }
}'
```

Post a trigger as its own comment:

```bash
gh pr comment {number} --body "@codex review"
```
