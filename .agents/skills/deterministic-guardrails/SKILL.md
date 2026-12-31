---
name: deterministic-guardrails
description: Push invariants out of prose rules into existing types, DB constraints, static analysis, and behavior tests. Use standalone or alongside Ponytail and spec handoff workflows.
---

# Deterministic Guardrails

Enforce invariants at the lowest deterministic layer the repo already supports: (1) types, schemas, and DB constraints, (2) static analysis and configured dead-code checks, (3) behavior, integration, contract, property-based, and compact text-golden tests, (4) runtime assertions, (5) prose only when layers 1-4 cannot express the check.

Pair with `ponytail`: use the repo's existing native mechanisms rather than adding speculative wrappers, custom frameworks, or unapproved dependencies.

- **Design:** Make illegal states unrepresentable with narrow types, discriminated unions, DB/schema constraints, or boundary parsers instead of prose warnings or duplicate app guards. Name tracked code, exports, or legacy paths superseded by the change and count their deleted lines in `additions + deletions` scope estimates (split large legacy purges into their own phase when over budget).
- **Dead code and AST edits:** Delete dead code, unused exports, and plan-listed superseded paths strictly within touched or superseded tracked files; never sweep unrelated files, unknown dirty paths, `.superpowers/`, or handoff dirs. Prefer already-installed AST tools (`ast-grep`, `jscodeshift`, `ts-morph`, or language tooling) for multi-file mechanical rewrites, keeping any throwaway codemod script in run scratch rather than the repo checkout.
- **Tests and static gates:** Favor behavior, integration, contract, property-based, or compact text-golden tests on the existing test stack over mock-heavy unit tests mirroring internals (avoid heavy binary fixtures). Run already-configured static gates (typecheck, strict lint, configured dead-code checks such as Fallow or knip, and behavior tests), matching pinned CI toolchains where available without installing unapproved packages or creating repo-local package caches.
- **Review fixes:** Guard each accepted bug or blocker at the lowest in-scope deterministic layer using existing mechanisms (narrow type, DB/schema constraint, or focused boundary, property, or concurrency regression test) without expanding into repo-wide lint-config edits, new dependencies, or broad refactors. Record wider static-analysis, lint, or test-consolidation ideas as `follow-up` items rather than blockers.

For cross-provider handoffs without local skill access, inline the four bullets above verbatim.
