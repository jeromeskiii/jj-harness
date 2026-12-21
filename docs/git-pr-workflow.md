# Git and PR workflow checklist

Owner workflow for changes to this repository. Agents should also follow the short standing rules in [`AGENTS.md`](../AGENTS.md).

### Preflight (before touching anything)

```bash
git status -sb                          # clean? on the default branch? ahead/behind?
git remote -v                           # no remote → skip push/PR steps entirely
gh auth status                          # ensure you have the necessary scopes
gh pr list --state open --json number,title,headRefName
```

Stop if:

- The working tree is dirty with changes you do not own.
- An open PR already covers the intended change.

Check for an existing PR before pushing. A pushed branch is public whether or not a PR ever exists.

### Branch first, commit there

```bash
git switch -c <type>/<short-description>   # e.g. feat/add-login, fix/null-check, docs/update-readme
git add -p                                 # stage selectively
git commit                                 # Conventional Commits preferred: feat(scope): description
```

Never commit directly to the default branch.

If the default branch already has unpushed local commits, pause and decide whether they should be included or handled separately.

Review before committing:

```bash
git diff --cached --stat
git diff --cached
```

Scan for secrets (`gho_|ghp_|sk-|AKIA|BEGIN .*PRIVATE|api[_-]?key|password|token|secret`).

If a credential ever touched a temporary directory, delete it there too.

### Push the branch and open the PR

```bash
git push -u origin <branch>
gh pr create --base <default-branch> --head <branch> --title "…" --body-file <file>
```

PR body should include:

- Clear summary of what changed and why
- Linked issues or findings (or a plain statement if none)
- Test results (commands run, pass/fail counts, relevant output)
- Any validation evidence a reviewer can reproduce

Nothing goes in the body that a reviewer cannot reproduce from the commands or links listed.

If the work is already on the default branch: No meaningful PR is possible. Do not manufacture one (cherry-picking onto a stale base produces an empty diff; reverting and re-landing creates churn). Report the situation and use branch-first for future changes.

### Verify PR status

```bash
gh pr view <n> --json commits,baseRefName,headRefName,files
gh pr checks <n>                           # or inspect the run: gh run view <id>
gh api repos/<owner>/<repo>/branches/<default>/protection
```

Confirm:

- The intended commits are on the PR branch (not already on the default branch)
- CI jobs are successful (or understand why they are not)
- The file list matches what you committed

Branch protection: Check whether the repository actually enforces required status checks or reviews. On many free/private plans protection is not enforceable. Treat green CI as advisory evidence unless you have confirmed required checks are active. Address real failures before merging.

### Clean up the workspace

Remove only what this session created (temporary scripts, throwaway logs, generated leftovers, especially anything containing tokens or credentials).

Preserve anything that serves as evidence, baselines, or belongs to another process. Do not run broad cleanup commands that could affect other work.

### Documentation follow-ups

Doc-only changes belong on the same branch:

```bash
git add docs/ # (or relevant files)
git commit -m "docs: …"
git push
git rev-parse origin/<branch>              # confirm the remote tip is your commit
```

Keep historical records honest. Do not rewrite past measurements or cited results just because the tree has changed since.

### Merge

```bash
gh pr merge <n> --merge --delete-branch    # or --squash / --rebase according to repo convention
gh pr view <n> --json state,mergedAt,mergeCommit
git log --oneline -1 origin/<default-branch>
```

Only merge after checks are green and any required approvals are present. "Looks good to me" in chat is not the same as a formal approval if the repository requires one.

### Restore the local repository

```bash
git switch <default-branch>
git pull --ff-only
git branch -d <branch>                     # -d (not -D) refuses to delete an unmerged branch
git push origin --delete <branch>          # if the remote branch still exists
git status -sb                             # should be clean and in sync
```

### Repository maintenance (optional but useful)

```bash
git fetch --prune                          # report what was pruned
git count-objects -v
git gc --auto                              # usually a no-op unless thresholds are exceeded
git fsck --no-progress --no-dangling       # integrity check
```

Avoid aggressive pruning of unreachable objects if you may still need to recover from recent amends or rebases. Skip heavy maintenance on repositories that are already clean.

### Final verification and status report

```bash
git log --oneline -1
git status -sb
git rev-list --left-right --count origin/<default-branch>...<default-branch>
gh run list --branch <default-branch> --limit 1 --json headSha,status,conclusion
```

Report should include:

- Final commit on the default branch
- Active branch (should be the default branch)
- Merge status (or explicit note if work was already on the default branch)
- CI conclusion
- Any local verification results
- Documentation state

List unresolved items with their cause (missing approvals, plan-gated protection, untracked files you did not create, historical data left unchanged, etc.). "Done" without that list is a claim, not a status.

### Key principles

- Preflight before push — check for existing PRs and dirty state before the branch becomes public.
- Branch protection is verified, not assumed — confirm whether checks and reviews are actually required.
- Evidence and history stay intact — do not rewrite past results or delete records just to make the tree look tidy.
- Reviewability — every claim in the PR body should be reproducible by a reviewer from the listed commands or links.
