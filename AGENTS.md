# Repository agent instructions

Full owner Git/PR checklist (commands, stop conditions, verification, status report): [`docs/git-pr-workflow.md`](docs/git-pr-workflow.md).

Standing rules (summary):

- Before pushing a branch, inspect the working tree for tracked and untracked changes and check existing pull requests for overlap. Preserve unrelated work and resolve any overlap before making the branch visible to others.
- Verify the target branch's protection rules and applicable rulesets; do not assume checks or reviews are required. Report the actual required checks, review count, and relevant enforcement or bypass settings. Merge only after required checks and approvals are satisfied.
- Preserve evidence and history. Do not rewrite past results or delete records just to make the tree look tidy.
- Make every claim in a pull request body reproducible by a reviewer from the commands or links listed in that body. Clearly identify untested behavior and limitations.
