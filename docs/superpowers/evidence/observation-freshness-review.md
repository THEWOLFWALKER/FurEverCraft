# Observation stale-age / epoch freshness review — baseline f5e181f

## Formal path reviewed

`ToolRouter.observeBody` captures the bridge context epoch before awaiting the body observer, then rejects if the epoch or full body context no longer matches. Tool admission rejects unavailable observations; remember requires a current, non-gap observation before persisting a verified place. `MemoryService.assertObservationFresh` rejects invalid timestamps, future clock skew and observations older than the configured freshness window. Persisted places resolve as `current`, `stale`, `unknown` or `invalid`; return-to-place and prerequisite evaluation do not turn stale/unknown into success. `runWriteSkill` captures context epoch and rechecks before prepared/dispatched/settled effect boundaries, settling an epoch change as ambiguous rather than confirmed.

## Existing failure evidence

A deterministic integration fixture replaced `peek`/`observe` with an observation whose `bodyEpoch` was `retired`. `control.status` reported unknown/gap with no pose, `get_state`, `query_local_world`, and `remember_place` returned `observation-context-changed`, and no place was stored. A separate stale-age fixture uses an injected observation lag beyond the freshness limit and rejects navigation before any input submission. Timestamp tests cover stale, future-skew and invalid observations without wall-clock sleep. Scope mismatch is rejected separately as `observation-scope-mismatch`; unknown remains unknown rather than false.

## Result

No unguarded formal path was found in this review requiring a product change. Existing protections cover fresh success, stale rejection, epoch change, scope change, action confirmation and reopen paths. This package is therefore **done-limited** as a verified review/regression package, not a new generalized freshness refactor. Tests ran under Node 22.23.4, one worker: integration wiring, P10–P13, memory scope/time and quarry reopen, 86/86 passed; typecheck and diff-check passed. No sleeps, real game, browser, Windows, doctor, owner, chat or CAS changes were made.
