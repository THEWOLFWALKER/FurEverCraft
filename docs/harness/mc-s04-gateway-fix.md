# MC S04 ActionGateway timed-dig failure · fixture premise fix

Status: `done-limited` for the targeted S04 regression; not final MC acceptance. Verification used
no game, external API or desktop input.

## Reproduction at HEAD 9153543 (Node 22.23.4)

```
npx vitest run --config vitest.config.ts --maxWorkers=1 --minWorkers=1 \
  tests/unit/s04-action-gateway.test.ts
```

Before the fix: **11/12 passed, 1 failed**.

Failing assertion: `tests/unit/s04-action-gateway.test.ts:137`, expecting one effect with status
`may-have-dispatched`, received `effects=[]`.

## Timing contract: skill -> adapter -> callback -> gateway

The 3D skill dispatch contract is:

1. `gatherBody` builds the `beforeDispatch` callback and passes it in the `DigOptions` given to
   `body.digBlock` (`src/skills/navigation.ts`).
2. The adapter executes that callback immediately **before** writing/mutating the body/world; the
   simulated adapter does so after checking the target, before `world.setAir` (`src/fixtures/body-adapter.ts`).
3. The callback calls the router's `beginEffect`, which prepares the effect and records the
   `may-have-dispatched` gateway barrier before the body input proceeds.

The test sink therefore must call `options.beforeDispatch()` before it blocks or throws; otherwise
it is not modeling the production adapter and the resulting `effects=[]` is a fixture artifact.

The timed-dispatch test replaced `adapter.digBlock` with a mock that signaled `reachedDispatch`
and returned a never-resolving promise **without calling `options.beforeDispatch()`**. Therefore
no effect was prepared by design; the assertion was correct and the fixture was wrong.

This is not an ActionGateway defect and the assertion was not weakened. The fix makes the test sink
honor the same contract:

```ts
options?.beforeDispatch?.();
return new Promise(() => undefined);
```

After that, the durable row is genuinely `may-have-dispatched` at the barrier, and the later
timeout settlement is `ambiguous` (never confirmed).

## Added same-class coverage

- Cancellation immediately after the barrier: effect status `ambiguous` with
  `evidence.reason: 'canceled'`; execution terminal status `canceled`; no second dig. The test has
  a bounded race guard, and removing `cancelOwnedExecutions()` turns it red (the assertion cannot
  be satisfied by an unrelated timeout).
- Dispatch-sink exception after the barrier: effect status `ambiguous` with
  `evidence.reason: 'dig-dispatch-or-verification-failed'`; no success.
- Store close/reopen with a `may-have-dispatched` dig intent: only persistence is asserted (the
  same pending row remains, no confirmed row). This is deliberately **not** claimed as recovery
  or no-replay evidence; that contract is exercised by the real C2 recovery suite
  (`tests/unit/c2-recovery-events.test.ts`).

## Verification

```
npx vitest run --config vitest.config.ts --maxWorkers=1 --minWorkers=1 \
  tests/unit/s04-action-gateway.test.ts \
  tests/unit/s04-effect-coordinator.test.ts \
  tests/unit/c2-recovery-events.test.ts \
  tests/unit/p23-fault-combinations.test.ts
npx tsc --noEmit -p tsconfig.json
```

Result after fix: S04 **15/15**, related targeted suites **46/46**, typecheck exit 0. The test uses
in-memory/file SQLite and a controlled simulated dig sink only; no real world or game process.
