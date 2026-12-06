# Cross-process model-turn continuation / active-goal recovery — baseline b816218

## Contract audit

The formal serve/reopen path persists goals, executions, effects, command receipts and model-turn completion state in SQLite. On restart, `SessionRuntime` recovers durable execution/effect state and `TaskScheduler` can select an active goal in the current resolved scope. `AgentLoop`/`ProviderSession` transcripts and provider continuation state are process-local; they are not serialized into SQLite and are not reconstructed from a provider transcript after process restart.

Consequently, an active goal can be selected for a new scheduler wake and replanned against a fresh body, but this is **not** model-turn continuation. An interrupted model request is durably reported as `model-turn-incomplete`; replaying its command returns the stored unknown receipt and does not call the provider or duplicate the already-confirmed effect. Goal revision and scope gates remain active. A paused goal does not autonomously wake until explicitly resumed/acted upon.

## Evidence

Node 22.23.4, one worker: persistence, model reopen, quarry reopen, public CLI restart/recovery and assembly regressions **48/48 passed**; typecheck and `git diff --check` passed. Tests cover durable goal/execution/effect recovery, interrupted model turn, unknown receipt replay, no duplicate body action, fresh-body replan, goal revision conflict and scope selection. The fixtures use injected providers/bodies and do not prove a paid provider transcript or real game continuation.

No production change was made: review found no concrete lost/duplicate/incorrect state in the existing guarded recovery contract. This package is **done-limited** for durable goal recovery and explicitly **not-done** for cross-process provider/model transcript continuation.
