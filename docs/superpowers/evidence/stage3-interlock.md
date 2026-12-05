# Stage 3.2 interlock evidence

Status: done-limited (offline SQLite/runtime only).

Commands:
- `npm run test:offline -- tests/unit/runtime-shutdown.test.ts tests/unit/p01-p04.test.ts --maxWorkers=1 --minWorkers=1`
- `npm run typecheck && npm run build`

Results:
- Factory entry regression: `/tmp/fec-plan0.voJfnMtC/interlock-factory-final.log`, exit 0; runtime-shutdown tests passed (single worker), RSS 345223168 B, residual 0, watchdog stop none.
- Interlock regression: `/tmp/fec-plan0.voJfnMtC/interlock-real.log`, exit 0; runtime-shutdown and ownership tests passed (single worker).
- Existing red probe: `/tmp/fec-plan0.voJfnMtC/interlock-red.log`, exit 0; same-file/readonly behavior already passed and was not a valid red test.
- Runtime wiring verified: ownership acquire precedes store migration; non-clean persisted interlock rejects startup; close writes closing, then clean on verified cleanup, uncertain on timeout/failure; uncertain retains ownership.
- Resource peak targeted regression: RSS 452042752 B; residual processes 0; watchdog stop none.
- Typecheck/build: `/tmp/fec-plan0.voJfnMtC/interlock-build.log`, exit 0; RSS 689688576 B; residual processes 0; watchdog stop none.

Limits: synthetic offline SQLite and injected bridge shutdown only; no real child/helper process, Minecraft server, OS input, or browser. Stage 3.1 scope evidence remains in `stage3-persistence-scope.md`.
f20a6a1667840d631966287ad6063454fd02230d6e8ccafe4edf037850a1a1b1  src/execution/factory.ts
5dfcc3ba39f97527e5173a57fb0ac7c779abf1f74d252e01bb8950ecadb34787  src/execution/ownership.ts
14112239b52d402859fb9304e01c2da4e27ade17198114f0ba3c1973d6dfd7c1  src/persistence/store.ts
26d1f01401de7242b2d5e674bfdee750af537b13820b0ad45a234397966c999d  tests/unit/runtime-shutdown.test.ts
d699f95403f6dba129239dada83a2db264504006a32d2043cfeb8f8c0a0410da  tests/unit/persistence.test.ts
