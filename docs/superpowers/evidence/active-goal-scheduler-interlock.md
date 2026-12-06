# Active-goal scheduler wake / interlock restart audit — baseline 441bdcf

## Formal path

`GoalManager.activeForScope` and `selectScopedWakeGoals` select only active, resolved goals whose durable scope equals the current body scope. Paused goals are excluded. `TaskScheduler.wake` rejects paused/stopped schedulers, coalesces duplicate reasons, and generation-aborts stale in-flight wakes after human pause/control. Runtime factory's scheduler wake performs one bounded AgentLoop turn for the selected active goal; it does not select foreign or unresolved goals.

Runtime startup acquires the existing owner before SQLite migration/use, rejects a previous non-clean interlock, recovers pending receipts before commands, and writes `active`/`closing`/`clean`/`uncertain` interlock states through shutdown. A clean close removes the owner lock; uncertain cleanup retains ownership and blocks a new owner. Recovery tests use independent processes/SQLite files where applicable; no second owner or duplicate execution was observed.

## Evidence

Node 22.23.4, one worker: persistence/reopen, autonomous scheduler, P18 scheduler, real-clock process-fault scheduler/quit, quarry reopen and runtime shutdown regressions **45/45 passed**; typecheck and `git diff --check` passed. Coverage includes active scoped wake, paused wake rejection, human-control stale wake cancellation, clean shutdown, unclean interlock refusal, lock/owner lifecycle, pending receipt recovery, and no duplicate action after restart. No game or paid API used.

No production defect was found, so no source code change was made. This is a **done-limited** audit: it proves durable goal selection and safe restart/interlock behavior with local SQLite/injected bridges, not a real game process or external provider.
