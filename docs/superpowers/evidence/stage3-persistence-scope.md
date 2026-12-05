# Stage 3 persistence scope evidence

Status: done-limited (offline SQLite only; legacy migration/read-only matrix remains bounded to unit coverage).

## Reproducible commands
- `npm run test:offline -- tests/unit/persistence.test.ts --maxWorkers=1 --minWorkers=1`
- `npm run typecheck && npm run build`

## Results
- Red: `/tmp/fec-plan0.voJfnMtC/persistence-scope-red.log`, exit 1; unresolved `scope_key IS NULL` leaked into scoped executable reads.
- Green: `/tmp/fec-plan0.voJfnMtC/persistence-scope-green2.log`, exit 0; 12/12 tests passed.
- Build: `/tmp/fec-plan0.voJfnMtC/persistence-scope-build.log`, exit 0; typecheck and build passed.

## Resource bounds
- Green test RSS peak: 302465024 B; residual processes: 0; watchdog stop: none.
- Build RSS peak: 690360320 B; residual processes: 0; watchdog stop: none.

## Contract
Scoped execution reads require exact resolved `scope_key`; foreign and unresolved rows are excluded. Schema migration set remains stable at v7 across two in-memory openings.

## SHA256
14112239b52d402859fb9304e01c2da4e27ade17198114f0ba3c1973d6dfd7c1  src/persistence/store.ts
909ea9081272bc656843c5cdf87fa65a3dce86afe2ea38cb594e8726512dbeaa  tests/unit/persistence.test.ts


Limits: no real Minecraft/server/browser/OS input; synthetic offline SQLite fixtures only.

## Stage 3.2 interlock status
- Not implemented: current store exposes readonly/query_only only; no PID/helper ownership or takeover API exists in the real store contract.
- A v4 same-file reopen plus readonly mtime/schema test was added and exited 0 in `interlock-red.log`; because existing behavior already passes, it is not a valid red test.
- No interlock green claim or migration evidence is recorded; further work is blocked on an explicit ownership/interlock contract.
