# ActionGateway / EffectCoordinator ledger audit — baseline bdd244e

Formal skill, quarry HTTP, ActionGateway and recovery paths use the durable effect ledger. The lifecycle is `prepared` → `may-have-dispatched` (barrier) → `verifying`/terminal; `confirmed` is only legal after the barrier. Accepted/provider completion is not effect confirmation. `prepared` recovery remains ambiguous even when a target later exists. Recovery and normal settlement use CAS revisions and exact context/scope checks; cross-epoch or gap evidence stays ambiguous. Canceled/timeout/unknown outcomes cannot become confirmed.

A deterministic late-receipt regression now records timeout as ambiguous at revision N+1, then submits a stale `confirmed` receipt with revision N; the coordinator returns conflict and leaves the effect ambiguous. Existing formal tests cover accepted-only receipts, cancellation, prepared-but-never-dispatched recovery, dispatch uncertainty, scope/epoch mismatch, duplicate command receipts, no replay after HTTP recover and independent body observation.

Node 22.23.4, one worker: EffectCoordinator, recovery events, quarry HTTP reopen, integration wiring and P10–P13 formal entry regressions **102/102 passed**; typecheck and `git diff --check` passed. No product code change was needed; this is a done-limited evidence package. No real game or external provider was used.
