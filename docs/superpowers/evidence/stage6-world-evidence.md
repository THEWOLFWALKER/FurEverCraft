# Stage 6 independent world evidence

Status: done-limited (offline independent body/integration only; external Minecraft/client evidence not covered).

## Real call chain reviewed
- Independent 3D body fixture (`src/fixtures/simulated-body.ts` / body adapter) emits observations and accepts input plans; adapter counters and body pose are separate execution-side evidence.
- Runtime factory wires body adapter → Router observation reads → skills/navigation → Motor primitives → adapter sink, while SQLite `EffectCoordinator` persists prepared/dispatch/settlement states.
- `WorldState.apply()` is the observation oracle: validates context/sequence, source epoch, baseline/gap, freshness and demotes cells/fields to unknown on gaps. It is independent of control projections.
- `ControlService.executions/effects/status` reads scoped durable SQLite rows, not body pose; effect coordinator enforces dispatch barrier and CAS revisions.

## Matrix command/result
`npm run test:offline -- tests/unit/world.test.ts tests/integration/integration-wiring.test.ts tests/unit/s04-effect-coordinator.test.ts tests/unit/p23-provider-motor.test.ts --maxWorkers=1 --minWorkers=1`

Log: `/tmp/fec-plan0.voJfnMtC/stage6-matrix.log`, exit 1, RSS peak 721268736 B, residual processes 0.

- WorldState oracle: 20/20 passed (context mismatch, sequence gap, stale fields, baseline/epoch fencing, immutable snapshots).
- EffectCoordinator: 10/10 passed (prepared barrier, ambiguous recovery, legal transitions, revision conflict).
- Motor/provider fault matrix: 4/4 passed.
- Integration wiring: 26/27 passed. Valid red: `P09 ... runs an attached CLI command ...` expected `runtime.control.executions()` to contain succeeded execution after independent body reached pose `(2,0,3)`, but received `[]` at `tests/integration/integration-wiring.test.ts:541`.

## Phase 1 root-cause boundary trace
- P09 input context at `tests/integration/integration-wiring.test.ts:25` contains server profile, world, dimension and ephemeral epochs, but no stable `accountId`.
- `ControlService.executions()` calls `stableScopeRead()` and then `store.listExecutionsPageForScope(...)`; this is an exact resolved-scope query, not an unscoped projection.
- Runtime loop/executor persists execution rows with the raw body context. Because the fixture context lacks required stable identity, its row is unresolved (`scope_key IS NULL`). Scoped reads intentionally exclude unresolved rows.
- Independent boundaries observed before the failed query: body pose `(2,0,3)`, adapter accepted counter > 0, status route body revision/pose. The failing boundary is the control scoped durable read.
- Comparison: resolved-scope integration cases include account/world/dimension identity and are visible through scoped reads; this P09 fixture does not satisfy that precondition.

## Root-cause conclusion
The failure is an invalid test precondition, not a persistence loss or timing defect: P09 demands a scoped execution from an unresolved context. No production fix or weakened assertion was made. The minimal diagnostic needed before any test change is to log/assert the runtime scope resolution and persisted row `scope_key` independently; only then can a resolved-context red/green test be written.

## Minimal test correction and green verification
- P09 now uses a resolved `BodyContext` with `accountId: 'integration-account'` consistently for `make3D({ context: resolvedContext })`, `FakeClientBridge`, and runtime body adapter. `dimension: 'overworld'` is mapped by `resolveStableScope` to the required `dimensionId` field; server/world/account identity is complete.
- Pre-correction invalid failure: `/tmp/fec-plan0.voJfnMtC/stage6-matrix.log`, exit 1, P09 received `[]` because the fixture context was unresolved.
- First correction attempt `/tmp/fec-plan0.voJfnMtC/stage6-p09-green.log`, exit 1, exposed the adapter-context mismatch (`body-adapter-context-mismatch:accountId`) because `make3D()` still built the adapter with the old context; this was corrected without production changes.
- Correct P09: `/tmp/fec-plan0.voJfnMtC/stage6-p09-green2.log`, exit 0.
- Full Stage 6 matrix: `/tmp/fec-plan0.voJfnMtC/stage6-matrix-green.log`, exit 0; RSS 612122624 B, residual processes 0.
- Typecheck/build: `/tmp/fec-plan0.voJfnMtC/stage6-build.log`, exit 0; RSS 686788608 B, residual processes 0.

## Interpretation / limits
The corrected vertical test independently observes body pose/adapter acceptance and the resolved scoped durable execution, so the prior projection/fixture self-proof issue is removed. Stage 6 is `done-limited` for offline independent fixtures only; Browser/Minecraft/OS input and external server remain out of scope.
