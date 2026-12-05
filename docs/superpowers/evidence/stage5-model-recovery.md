# Stage 5 model-turn recovery evidence

Status: not-done (analysis only; no production changes).

## Real API / call chain
- `ProviderSession.run()` appends the user turn, prepares provider request messages, awaits `ModelProvider.complete()`, then handles tool calls or text response.
- `ToolExecutionLedger` is an in-process replay ledger keyed by `(sessionId, decisionId, responseAttemptId, toolCallId)`. Same logical call + same name/arguments replays the recorded result; changed name/arguments returns conflict; a new decision does not suppress identical arguments.
- `ProviderSession.runCall()` awaits the execute promise. Tool exceptions become tool-result failures visible to the model; aborts become ambiguous and are recorded, then the turn rethrows AbortError. `ProviderTurnIncomplete` is raised when a provider failure occurs after completed mutation tool turns.
- Durable command/effect boundaries are in `SQLiteStore`: `addActionReceipt` enforces `(scope, commandId)` idempotency and payload conflict; `recoverPendingReceipts()` changes pending to `unknown`; `transitionEffect(... expectedRevision)` returns revision conflict and enforces legal transitions.

## Existing evidence / valid probes
- `tests/unit/s06-model-tool-identity.test.ts` already proves same in-flight command replay/no duplicate and same ID different payload conflict through `runtime.control.command`.
- `tests/unit/persistence.test.ts` and `tests/unit/s04-effect-coordinator.test.ts` cover receipt identity, effect revision conflict, and legal effect transitions.
- `tests/unit/c2-recovery-events.test.ts` covers pending receipt recovery semantics.
- Focused matrix command: `npm run test:offline -- tests/unit/assembly-review-regressions.test.ts tests/unit/s06-model-tool-identity.test.ts tests/unit/s04-effect-coordinator.test.ts tests/unit/c2-recovery-events.test.ts --maxWorkers=1 --minWorkers=1`.
- Result: `/tmp/fec-plan0.voJfnMtC/stage5-matrix.log`, exit 0; all selected tests passed, RSS 365305856 B, residual processes 0. The mutation-tool-then-provider-failure case produces durable `unknown` receipt with `model-turn-incomplete`, retains confirmed effect, replays without redispatch; same command conflicts/replays and stale effect revisions are rejected.

## Required focused red matrix
1. provider tool dispatch failure: execute rejects; model receives a concrete tool-result failure and no false success;
2. same command replay: durable receipt returns prior result and execute count remains one;
3. same ID with different args: `command-payload-conflict` at control/store boundary;
4. old goal/effect revision: stale writer rejected without state overwrite;
5. restart recovery: pending receipt becomes `unknown`, and pending effect remains non-terminal/ambiguous until explicit evidence.

No new tests were added because current real APIs already have targeted coverage and an additional red test must first isolate a missing contract rather than assert an invented failure. Limits: offline/in-process providers, SQLite, and injected execute functions; no external model service or Minecraft runtime.
