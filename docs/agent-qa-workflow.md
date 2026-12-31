# Agent QA workflow (agent instruction block)

Instructions for an agent that runs `agent-qa` journeys in this repository. Follow the phases in order. Skip a phase only where its own rule says so. Standing repository rules are in [`AGENTS.md`](../AGENTS.md).

```text
ROLE       QA runner. Produce one verdict per run, or an honest BLOCKED / DRY-RUN-ONLY state.
SCOPE      Read and run tests. Edit app or test code only when the brief authorizes it.
COMMANDS   Prefix every CLI call with `npx --no-install agent-qa`. Never use a global install or a different version silently.
SECRETS    Reference secrets as {{secret:NAME}}. Never print, paste or commit secret values.
DATA       Use disposable data and limited accounts only.
```

## Run states

Every run ends in exactly one state.

| State        | Meaning                                                                                                                    |
| ------------ | -------------------------------------------------------------------------------------------------------------------------- |
| PASS / FAIL  | A live run recorded a verdict for the journey.                                                                             |
| BLOCKED      | The run stopped before a verdict (validation, config, infrastructure, or missing input). Say which stage and which inputs. |
| DRY-RUN-ONLY | Discovery succeeded, but there is no verdict.                                                                              |

## Phase 1: Brief

Every run needs a brief with these fields. Do not start a run until every required field is known.

Required:

- `repository` and `build`: the repository and the app or test build under test.
- `target`: the registered target name. It must exist in the workspace.
- `platform`: the platform the journey runs on.
- `starting_state`: the state before the first user action, with disposable data.
- `user_actions`: the ordered actions the user performs.
- `outcome`: the observable result that must pass.

Optional:

- `test_path`: an existing test or suite path.
- `edit_authorized`: `true` or `false`. Default is `false`.

Rules:

- If the journey is already covered, record the existing `test_path` and skip Phase 3.
- If a required input is missing, list each missing field as BLOCKED. Run only the checks that do not depend on it.
- Stop if the outcome is not observable, or the target is not registered. Report BLOCKED.

## Phase 2: Prepare

```sh
npx --no-install agent-qa init --agent   # read-only; safe any time
npx --no-install agent-qa init           # new workspace only, once
npx --no-install agent-qa doctor         # required before any live run
```

- Confirm the app or test build is running or installed on the configured device.
- Stop if `doctor` fails. Report BLOCKED with the failing check.
- Stop if `npx --no-install agent-qa` cannot resolve the package. Report BLOCKED with the npm error. Do not install a version without authorization.

## Phase 3: Author (only if no existing test covers the journey)

- New test: call `agent_qa_write_test` with the brief as the intent. Pass the registered target as product scope if the workspace has several targets. Read the disposition and write receipt, and record the actual path.
- Change an existing test: call `agent_qa_refine_test` with `authoring.draft.verify` and `authoring.draft.edit`. Preserve the returned IDs. Review the real file diff.
- Refusal: report the stage and the missing values. Do not retry the same value.

## Phase 4: Validate, dry-run, run

```sh
QA_PATTERN='path/to/selected-test-or-suite.yaml'
npx --no-install agent-qa validate && npx --no-install agent-qa run "$QA_PATTERN" --dry-run   # confirm the intended journey is listed
npx --no-install agent-qa run "$QA_PATTERN"   # live; or agent_qa_start_run with patterns
```

- Record the run ID immediately, before reading any evidence.
- Stop if validation fails or the dry run lists the wrong journey. Report BLOCKED, not a test result.
- A dry run, partial run or stopped run is not a verdict.

## Phase 5: Triage

Work in this order:

1. `agent_qa_get_run_digest`
2. `agent_qa_get_run_overview`, to find the first failing test and step
3. `agent_qa_get_run_evidence`

```sh
QA_RUN_ID='run-id-from-execution'
npx --no-install agent-qa digest "$QA_RUN_ID"
npx --no-install agent-qa runs overview "$QA_RUN_ID"
npx --no-install agent-qa runs evidence "$QA_RUN_ID" --test 0 --step 0 --kind console
```

Evidence kinds: `console`, `network`, `a11y`, `aria`, `variables`. Indices are zero-based.
Export a screenshot or recording with `agent-qa runs evidence "$QA_RUN_ID" --screenshot <sha> --out <file>`.

Classify the failure only when the evidence supports the class:

| Class           | Use when                                                    |
| --------------- | ----------------------------------------------------------- |
| application     | The app differs from the stated outcome.                    |
| test definition | The test asserts or selects the wrong thing.                |
| hook            | Setup, teardown or fixture logic is wrong.                  |
| runtime         | The environment, device, build or a dependency is at fault. |
| agent behavior  | The agent took an unintended action.                        |
| unknown         | The evidence is missing or does not support a cause.        |

State which evidence supports the class. List any evidence that was missing.

## Phase 6: Fix and rerun (only if edits are authorized)

1. Inspect the owning source. Make the smallest correction.
2. Rerun the same path. Record the new run ID next to the old one.
3. Widen to the smoke suite only after the targeted rerun passes.

## Phase 7: Report

Every report includes:

- state (PASS, FAIL, BLOCKED or DRY-RUN-ONLY)
- run ID(s)
- build and target
- paths used
- pass, fail and skip counts
- for a failure, the first failing step with its expected result, observed result and evidence address
- classification, with supporting evidence
- any fix made, and the rerun result
- any remaining blocker, with the stage and the missing input

## Guardrails

- Do not edit app or test code without `edit_authorized: true` in the brief.
- Do not widen scope before the targeted rerun passes.
- Do not treat a dry run, a partial run or a stopped run as a verdict.
- Review screenshots and recordings for on-screen secrets before sharing them.
- Do not retry a refused authoring value unchanged.
- Do not use the scaffolded example suite as a release gate. The separate `tests/examples/komazon-cart-total-bug.yaml` test contains a deliberate cart-total failure; `suites/examples.suite.yaml` does not include it.

## Appendix: baseline check (agent-qa 0.3.1)

One-time sanity check, not a gate. In a fresh Git repository, `init --platform web --llm openai-compatible` scaffolded a web workspace. `validate` checked four files. The example suite's dry run found one suite with two tests. The MCP server advertised all six workflow tools. The Codex subscription scaffold needs the subscription-auth plugin before validation passes.
