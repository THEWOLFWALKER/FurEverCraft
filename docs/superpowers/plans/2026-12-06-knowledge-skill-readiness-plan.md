# Knowledge and Skill Readiness Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development or executing-plans to implement this plan task-by-task. Steps use checkbox syntax for tracking.

**Goal:** Make the existing knowledge registry and skill registry form one trustworthy offline decision path: sourced knowledge is queryable with explicit scope/coverage/unknown semantics, and skills fail closed when required knowledge or body evidence is unavailable.

**Architecture:** Keep `KnowledgeService` as the source-aware read layer and keep `SkillManifest` as the capability declaration layer. Add only the narrow adapter/contract needed for Router precondition evaluation; do not import unverified Minecraft data, make synthetic data production-trusted, or create a second action executor. Model-facing queries receive scope from the trusted runtime, while skill arguments cannot select scope.

**Tech Stack:** TypeScript, Zod, SQLiteStore, Vitest, existing ToolRouter/ActionGateway/BodyPort contracts.

**Spec:** `docs/design/v0.3-implementation-handoff.md`, L2 knowledge/scope clauses, `src/autonomous/knowledge.ts`, `src/skills/registry.ts`, `src/agent/router.ts`.

## Global Constraints

- Do not start Minecraft, a server, a browser, OS input, desktop capture, or a paid model API.
- Do not download or vendor Minecraft JARs/assets or invent 26.3 samples.
- Unresolved scope, stale/gap observation, failed integrity, incomplete coverage, and candidate/unverified sources remain unknown or rejected; never upgrade them to verified facts.
- One body and one action gateway remain authoritative; no skill may create a second executor or direct production writer.
- Synthetic, loopback, and fixture results are limited evidence and must be labeled as such.
- Every durable knowledge fact retains source version and provenance; incompatible scope is invisible to normal action/query paths.

## Review Focus

- A source marked `verified` but missing a required predicate must return incomplete/unknown, not a negative fact; test in the knowledge query task.
- A partial or unresolved scope must not match a scoped fact; test both model-facing and trusted service queries.
- A conflicting pair of facts must be surfaced as conflict and must not satisfy a skill prerequisite; test in the Router/precondition task.
- A stale or gap body observation must not make a skill capability/action-ready; test with an observation-only body and independent sink.
- A direct skill function call without Router/ActionGateway must remain unit-only and must not be described as a production entry; test the public Router path and document the boundary.

---

### Task 1: Knowledge release/query contract

**Files:**
- Modify: `src/autonomous/knowledge.ts`
- Test: `tests/unit/knowledge.test.ts` and existing knowledge integration tests

**Interfaces:**
- Consumes: existing `KnowledgeRelease`, `KnowledgeQuery`, `KnowledgeQueryResult`, `KnowledgeCoverage`, `KnowledgeService`.
- Produces: a tested query contract that preserves `status`, `unknown`, `scopeStatus`, `coverage`, `conflicts`, `sourceVersions`, and `limits` for all source states.

- [ ] Write failing tests for verified complete, verified partial, failed integrity, candidate-inherited, unresolved scope, cross-scope, and conflict cases.
- [ ] Run the focused knowledge tests and record the first failing assertions.
- [ ] Implement only the missing status/coverage/conflict behavior in `KnowledgeService`; do not change source trust defaults.
- [ ] Re-run focused tests and the existing knowledge suite.
- [ ] Commit as `test/fix: make knowledge query states explicit` after review.

### Task 2: Trusted model/tool knowledge path

**Files:**
- Modify: `src/agent/router.ts`, `src/providers/tools.ts`, `src/execution/factory.ts` only where wiring is missing.
- Test: `tests/integration/knowledge-tool-wiring.test.ts`

**Interfaces:**
- Consumes: `KnowledgeToolQuerySchema`, `KnowledgeService`, runtime stable scope, existing tool result/error conventions.
- Produces: model-facing knowledge query whose scope is injected by the runtime and whose result distinguishes found, verified-not-found, incomplete, conflict, unavailable, and integrity-failed.

- [ ] Add a failing test proving model arguments cannot supply scope and cannot read another stable scope.
- [ ] Add a failing test proving unresolved runtime scope returns unknown/rejected without querying as global.
- [ ] Wire the existing knowledge service through the normal Router/tool path, not a second store reader.
- [ ] Verify source/version/provenance are present in the result and secrets are redacted.
- [ ] Run focused integration tests and existing tool identity tests.
- [ ] Commit as `feat: expose scoped knowledge through model tools` after review.

### Task 3: Skill knowledge prerequisites and fail-closed admission

**Files:**
- Modify: `src/skills/registry.ts`, `src/skills/preconditions.ts`, `src/agent/router.ts`.
- Test: `tests/integration/knowledge-skill-admission.test.ts`

**Interfaces:**
- Consumes: Task 1 query status and Task 2 trusted knowledge provider; existing `SkillManifest.prerequisites` and admission result types.
- Produces: explicit knowledge prerequisite results where only verified positive evidence satisfies a requirement; incomplete/conflict/unknown yields a stable rejection reason and no dispatch.

- [ ] Add failing tests for missing, incomplete, conflict, cross-scope, and verified-positive prerequisite states.
- [ ] Confirm the rejection occurs before ActionGateway dispatch and the independent input sink remains empty.
- [ ] Implement the smallest manifest/provider adapter; keep skill implementations free of direct knowledge-store access.
- [ ] Re-run focused admission and action-gateway tests.
- [ ] Commit as `feat: gate skills on verified scoped knowledge` after review.

### Task 4: Skill catalog and source manifest documentation

**Files:**
- Modify: `src/skills/registry.ts` only if declarations need correction.
- Create: `docs/knowledge/README.md`, `docs/knowledge/source-manifest-template.json`, `docs/knowledge/coverage-matrix.md`.
- Test: manifest/parser tests where applicable.

**Interfaces:**
- Consumes: existing importer and knowledge types; no external samples.
- Produces: an operator-facing catalog explaining each skill's required observations/knowledge, source status, and whether it is available in simulated, diagnostic, or observed-server modes.

- [ ] Document source classes, integrity rules, scope injection, freshness, and unknown semantics.
- [ ] Document every current skill as `verified-offline`, `synthetic-only`, `diagnostic-only`, or `blocked-external` with evidence links.
- [ ] Mark real 26.3 import as `not-run` where no legal verified sample is present.
- [ ] Validate the template and run documentation-linked parser tests.
- [ ] Commit as `docs: publish knowledge and skill readiness matrix` after review.

### Task 5: End-to-end offline scenario contract

**Files:**
- Modify: `src/autonomous/tasks.ts` only if the formal goal path lacks an existing hook.
- Test: `tests/integration/knowledge-skill-task.test.ts`.
- Evidence: `docs/superpowers/evidence/knowledge-skill-readiness.md`.

**Interfaces:**
- Consumes: scoped knowledge query, Router skill admission, ActionGateway, loopback body only as a labeled synthetic fixture.
- Produces: one reproducible offline chain proving a verified prerequisite permits a skill, missing/conflicting knowledge blocks dispatch, and a restart preserves unknown rather than replaying an uncertain action.

- [ ] Write the failing end-to-end test with a temporary SQLite store and independent sink.
- [ ] Run red, then implement the narrowest missing wiring.
- [ ] Run green under Node 22 single-worker mode.
- [ ] Write evidence with exact commands, counts, fixture provenance, and limitations; explicitly say this is not real Minecraft proof.
- [ ] Obtain independent read-only review, update `PROGRESS.md`, commit and push the reviewed changes.

## Completion Gate

The plan is complete only when each task has its own focused test result, independent review, evidence in the repository, and a final Node 22 typecheck/build plus the relevant offline suites on the same commit. Any missing real 26.3 sample, protocol adapter, or physical verification remains `blocked-external` rather than being hidden by simulated green tests.
