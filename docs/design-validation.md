# Design validation subsystem

`design/` is a repository-local validation subsystem, not a runtime module and not part of the published npm package. It owns design-specific evidence collection and policy decisions while the harness runtime remains responsible only for emitting a stable mutation event.

The boundary is intentional:

1. `src/runtime` emits `MutationEvent` records after accepted filesystem mutations.
2. `design/adapter-jj.mjs` consumes session events and normalizes them into design input.
3. `design/gate.mjs`, `eval.mjs`, `critic.mjs`, and the rule modules evaluate source, captures, accessibility evidence, and critic results.
4. `design/policy.mjs` and `promotion.mjs` keep waivers and rule promotion explicit; the runtime never emits a `DesignReport`.

This keeps design review optional for the CLI while giving the subsystem a clear contract and focused regression suite.

## Checks

```sh
npm run test:design
```

The command runs the design contract, capture, evaluation, fingerprint, gate, loading, mutation, policy, promotion, regression, and spacing-scale tests. `npm test` includes the same tests through `test/*.test.mjs`.

The subsystem is intentionally absent from `package.json.files`; published `jj-harness` artifacts contain the hardened CLI, not repo-local design fixtures or review policy.
