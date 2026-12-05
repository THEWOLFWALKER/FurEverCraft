# Stage 4 SSE cursor evidence

Status: not-done (analysis and valid offline probes only; HTTP slow-writer/resync remains unverified).

## Real API / call chain
- `EventHub(capacity, SQLiteStore?, defaultContext?)` creates a new `bootEpoch`; sequence starts at `store.getLatestCriticalSequence()`. `publish(..., durable=true)` writes independent bytes via `SQLiteStore.addCriticalEvent`; volatile events remain only in the ring.
- `EventHub.read(after, limit, filter?, visible?)` merges durable rows and retained ring entries, reports `gap`, `scannedCursor`, `availableFrom`, and returns event bytes independently of the projection.
- `createControlServer` exposes `/api/v1/events/stream` and `/events`, reads query `cursor`/`Last-Event-ID`, emits snapshot/gap/event frames, and bounds connections/bytes/polling.

## Valid red / probe commands
- `npm run test:offline -- tests/unit/p24-round3-data.test.ts --maxWorkers=1 --minWorkers=1`
- Red attempt: `/tmp/fec-plan0.voJfnMtC/stage4-sse-red.log`, exit 1, invalid fixture (`EventHub` import omitted; ReferenceError), not product behavior.
- Corrected probes: `/tmp/fec-plan0.voJfnMtC/stage4-sse-red2.log`, exit 0, 13/13 passed; initial fixture was invalid due to missing import.
- Real file-backed restart probe: `/tmp/fec-plan0.voJfnMtC/stage4-file-red.log`, exit 0. `hubA` closes file-backed `SQLiteStore`, `hubB` opens a new `SQLiteStore(file)`; bootEpoch changes, durable payload bytes replay, volatile payload is absent. Ring low-water/gap and scope-visible filtering also pass. These are valid passes, not red failures.

## Current gap
The remaining required red case is a real HTTP SSE slow-writer/resync observation (pending byte budget, gap/snapshot on overflow, and cursor continuity across reconnect). Existing tests expose `createControlServer` with fetch/readers but do not yet provide a deterministic slow writable socket or independent byte-level observer. No production SSE change made.

Limits: offline SQLite/in-process HTTP only; no browser, Minecraft server, OS input, or external network.
