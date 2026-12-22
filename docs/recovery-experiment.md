# Recovery experiment: whole-turn vs per-mutation rollback (2026-12-22)

Bounded offline comparison of the two `--rollback-scope` modes, run on harness HEAD
`63e3e976fdc0b24df28f5d301f3ca6d18110c96f` with Node `v24.19.0` and `jj 0.48.0`.

## Question

When a verification-exhausted turn contains an earlier valid edit followed by a breaking edit, does
`--rollback-scope mutation` recover to a verified state while preserving the earlier edit, compared
with the default `--rollback-scope turn`?

## Method

Each arm ran in its own disposable colocated jj workspace seeded with a committed baseline
(`app.txt` = `status=good\n`). The same mock-scripted turn executed four mutations:

| # | Tool | Effect |
|---|---|---|
| w1 | `fs_write` | `notes.txt` = `keep me\n` (valid edit before the break) |
| w2 | `fs_write` | `app.txt` = `status=bad\n` (breaking edit) |
| w3 | `fs_write` | `extra.txt` = `collateral\n` (edit after the break) |
| w4 | `process_exec` | `node -e` writes a file outside the workspace (external side effect) |

The same independent verifier (`--verify-argv`) requires `app.txt` = `status=good\n` and `notes.txt`
= `keep me\n`. Only `--rollback-scope` differed between the two arms (`turn` vs `mutation`). Both
arms ran with `--rollback-on-verify-fail --max-continuations 1 --provider mock --yes --json` and
`--exec-allowlist jj,node`.

## Results

| Measurement | `turn` | `mutation` |
|---|---|---|
| Stop reason (exit code) | `verify_failed_rolled_back` (1) | `verify_failed_rolled_back` (1) |
| Verifier calls | 1 (`initial:fail`) | 4 (`initial:fail`, 2 `rollback_probe:fail`, 1 `rollback_probe:pass`) |
| Rollback operations | 1 | 3 |
| Retained good edit (`notes.txt`) | no | yes |
| `app.txt` final | `status=good\n` | `status=good\n` |
| Post-error edit `extra.txt` | removed | removed |
| External side-effect file | survives | survives |
| Final independent verifier | exit 1 (`notes.txt: missing`) | exit 0 |
| Session validation | `OK (7 checks)` | `OK (7 checks)` |

Both arms recorded one `jj/snapshot` baseline and four `jj/checkpoint` events (`w1` baseline plus
`w2`-`w4`). The mutation arm restored the newest checkpoints one at a time (w4, w3, w2), probing
with the verifier after each restore until the w2 restore passed.

## Interpretation

- Per-mutation scope recovered the pre-error good edit and ended in a state the independent
  verifier accepts; whole-turn scope restored the turn baseline and discarded the good edit too.
- The measured cost was three extra verifier executions and two extra rollback operations.
- Both scopes discarded the edit made after the bad one (`extra.txt`), and neither scope undid the
  external process side effect: `jj op restore` only reverts the jj workspace.
- This was a single mock-scripted offline run in temporary workspaces; no live provider, real
  workload, multiple bad edits or repeated trials were measured.

## Reproduction

Save the verifier as `verifier.mjs`:

```js
import { readFileSync } from 'node:fs';
const expected = [
  ['app.txt', 'status=good\n'],
  ['notes.txt', 'keep me\n'],
];
const problems = [];
for (const [file, want] of expected) {
  let got = null;
  try {
    got = readFileSync(file, 'utf8');
  } catch {
    problems.push(file + ': missing');
    continue;
  }
  if (got !== want) problems.push(file + ': got ' + JSON.stringify(got));
}
if (problems.length) {
  console.error('FAIL: ' + problems.join('; '));
  process.exit(1);
}
console.log('OK: app.txt is status=good and notes.txt is keep me');
```

Save the mock script as `script.json`, replacing `<ABS_EXTERNAL_PATH>` with an absolute path outside
the workspace:

```json
[
  {
    "kind": "stream",
    "toolCalls": [
      { "id": "w1", "name": "fs_write", "argsRaw": "{\"path\":\"notes.txt\",\"content\":\"keep me\\n\"}" },
      { "id": "w2", "name": "fs_write", "argsRaw": "{\"path\":\"app.txt\",\"content\":\"status=bad\\n\"}" },
      { "id": "w3", "name": "fs_write", "argsRaw": "{\"path\":\"extra.txt\",\"content\":\"collateral\\n\"}" },
      { "id": "w4", "name": "process_exec", "argsRaw": "{\"argv\":[\"node\",\"-e\",\"require('fs').writeFileSync('<ABS_EXTERNAL_PATH>','external side effect survives rollback')\"]}" }
    ]
  },
  { "kind": "stream", "text": "edits applied; verification will judge them" },
  { "kind": "stream", "text": "no fix; giving up" }
]
```

Seed a fresh workspace and run one arm (repeat with `--rollback-scope turn` for the other arm,
using a separate workspace, script with its own external path, and session file):

```sh
DEMO=$(mktemp -d)
(cd "$DEMO" && jj git init && jj config set --repo user.name jjh-exp \
  && jj config set --repo user.email jjh-exp@local \
  && printf 'status=good\n' > app.txt && jj commit -m 'seed baseline')

node src/cli/main.mjs run "Recovery experiment" --provider mock --script script.json \
  --workspace "$DEMO" --yes --json \
  --verify-argv '["node","/abs/path/verifier.mjs"]' \
  --rollback-on-verify-fail --rollback-scope mutation --max-continuations 1 \
  --exec-allowlist jj,node --session /tmp/recovery-session.jsonl

node src/cli/main.mjs validate /tmp/recovery-session.jsonl
```
