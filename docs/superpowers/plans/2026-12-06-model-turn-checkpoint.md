# Model Turn Checkpoint Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use executing-plans for the ordered RED/GREEN below; no commit in this package.

**Goal:** Explicitly resume a safely ended, goal-bound model turn from minimal paired history under a fresh owner.

**Architecture / spec:** The approved lead contract for `f16a903`: opt in on a goal-bound `message`; resume by issuing a distinct `message` referencing the previous request ID and its public receipt payload hash. The SQLite checkpoint is not a general transcript, replay ledger, or opaque provider session. Resume is an isolated new decision with a deny-by-default, server-enforced read-only tool allowlist.

**Review focus:** real process reopen; old request replay and conflicting hash; scheduler not replaying a held goal; cancellation and crash; unknown effects or malformed checkpoint; raw text and tool details not persisted.

- [x] RED: exercise production HTTP commands against a real runtime built into two Node children sharing one file DB and a synthetic dispatch sink. A runs a confirmed effect and injected provider failure; B replays the old receipt, attempts invalid claims, then resumes and tries a repeated effect via a fresh tool id. Cover cancel/unsafe startup rejection.
- [x] GREEN: migrate SQLite to 9; fenced row keyed by stable scope/goal with revision, request ID/hash and owner. Atomically admit and seal only verified complete histories. Fence paused/stopped/canceled, changed goal and stale owners. Block same-revision ordinary/scheduler model admission while held, not operator commands.
- [x] Wire canonical AgentLoop and ProviderSession pairing/failure callbacks and isolated read-only continuation to ControlService. Allowlist tiny summaries and generated call IDs only. Add CLI commands exposing the source receipt and accepting its identity.
- [x] Verify Node22 build/typecheck, focused single-worker integration/migration/ownership/CLI regressions and diff check. Record scope and limitations in evidence and PROGRESS.
