# Release hardening policy

The source and license for `jj-harness` are MIT. Release builds retain BLA hardening because the published artifact is generated from `src/`, but use the `balanced` intensity rather than `bankrupt`.

The decision is based on a same-input comparison with `bla-agents` 3.10.15:

| Intensity | Hardened output | Reported defense score | Operational cost |
|---|---:|---:|---|
| `balanced` | 8.17 MB | 93 | Large generated files; self-seal still rejects debugger/preload tampering |
| `bankrupt` | 26.76 MB | 93 | 3.3× larger output with the same reported score and more decoy/stack-trace noise |

`bankrupt` is not a good default for an MIT-licensed developer CLI: users need inspectable failures, practical package sizes, and normal debugger/profiler workflows. `balanced` preserves self-seal and integrity binding without treating reverse engineering as the product threat model.

The build also passes `--max-artifacts 256` and parses BLA's JSON report. It fails if BLA reports failed or truncated coverage, so a partial hardened `dist/` cannot silently ship.

Run the release build with:

```sh
npm run build
```

BLA remains a pinned dev dependency and is not a runtime dependency of the CLI. The remaining supply-chain risk is the build tool itself; CI should keep the lockfile pinned and run the packaged-CLI smoke check before publishing.
