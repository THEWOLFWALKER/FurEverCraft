# Stage 4 SSE cursor evidence

Status: `not-done` for full Stage 4. The restart cursor defect and its HTTP acceptance are recorded separately from the outstanding deterministic slow-socket case.

## Real API / call chain
- `EventHub(capacity, SQLiteStore?, defaultContext?)` creates a new `bootEpoch`; sequence starts at `store.getLatestCriticalSequence()`. `publish(..., durable=true)` writes independent bytes via `SQLiteStore.addCriticalEvent`; volatile events remain only in the ring.
- `EventHub.read(after, limit, filter?, visible?)` merges durable rows and retained ring entries, reports `gap`, `scannedCursor`, `availableFrom`, and returns event bytes independently of the projection.
- `createControlServer` exposes `/api/v1/events/stream` and `/events`, reads query `cursor`/`Last-Event-ID`, emits snapshot/gap/event frames, and bounds connections/bytes/polling.

## Valid red / probe commands
- `npm run test:offline -- tests/unit/p24-round3-data.test.ts --maxWorkers=1 --minWorkers=1`
- Red attempt: `/tmp/fec-plan0.voJfnMtC/stage4-sse-red.log`, exit 1, invalid fixture (`EventHub` import omitted; ReferenceError), not product behavior.
- Corrected probes: `/tmp/fec-plan0.voJfnMtC/stage4-sse-red2.log`, exit 0, 13/13 passed; initial fixture was invalid due to missing import.
- Real file-backed restart probe: `/tmp/fec-plan0.voJfnMtC/stage4-file-red.log`, exit 0. `hubA` closes file-backed `SQLiteStore`, `hubB` opens a new `SQLiteStore(file)`; bootEpoch changes, durable payload bytes replay, volatile payload is absent. Ring low-water/gap and scope-visible filtering also pass. These are valid passes, not red failures.

## HTTP restart regression

- [`sse-restart.test.ts`](../../../tests/integration/sse-restart.test.ts) starts two sequential runtimes on loopback using the same temporary SQLite file. An independent SSE frame parser saves the first runtime's actual snapshot ID at sequence 2, after seeing one durable and one volatile event. The second runtime starts from durable sequence 1 and adds 0, 1, or 3 volatile events (new heads 1, 2, 4).
- Product red: `/tmp/fec-plan0.voJfnMtC/stage4-http-red.log`, exit 1, three assertion failures. At head 1 the server reported ordinary `cursor-ahead`; at head 2 it emitted only a snapshot; at head 4 it replayed from above 2, silently skipping a reused sequence. The parser saw valid HTTP responses in all cases.
- Root cause: bare sequence IDs are not unique after volatile events are lost at boot. SSE now emits opaque `bootEpoch:sequence` IDs and keeps decimal JSON cursors and durable event identity separate. A mismatched boot or unqualified legacy resume gets an explicit gap followed by a head snapshot. The terminal gap carries no ID and cannot advance native EventSource's resume watermark.
- Web subscription tests inject a DOM `EventTarget` stand-in (no browser) and exercise the production subscription callbacks: accept a lower new-boot snapshot, discard late old-boot event and snapshot frames, and fence callbacks after the old source closes. The replacement source URL carries the new low-water cursor. CLI attach also keeps the opaque SSE ID separate from displayed numeric event sequence.

## Verification

All verification was serial through the resource/watchdog wrapper, one Vitest worker, no watchdog interruption and no owned processes remaining after each completed invocation.

| Check | Log | Result |
|---|---|---|
| Restart red: HTTP only | `stage4-http-red.log` | Exit 1, 3 expected product assertions; aggregate peak RSS 366,456,832 B |
| Legacy numeric resume red after tagged-ID fix | `stage4-numeric-red.log` | Exit 1; bare `Last-Event-ID: 2` still did not reset at that point |
| HTTP SSE + Web subscription + scope + budget/trace matrix | `stage4-final-green2.log` | Exit 0, 54/54, peak RSS 444,342,272 B |
| Node 22.23.4 app typecheck, app build, Web typecheck and static build | `stage4-build2.log` | Exit 0, peak RSS 686,280,704 B |
| CLI attach through loopback ControlService, including disconnect/reconnect | `stage4-cli.log` | Exit 0, 2/2, peak RSS 408,444,928 B |

Logs: `/tmp/fec-plan0.voJfnMtC/`. The verified restart behavior is `done-offline`; the broader stage retains the gap below.

## Remaining coverage

Real slow-writer behavior (a deterministic stalled TCP reader, pending-byte pressure from actual socket drainage, and reconnect after such a disconnect) remains `not-done`. The configured oversize-budget fixture is not equivalent. Browser/E2E and 360/768/1024 visual acceptance were not run. No real Minecraft, OS input or external network was used.
