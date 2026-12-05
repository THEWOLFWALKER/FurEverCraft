# Stage 4 SSE cursor evidence

Status: `done-offline` for the reviewed SSE/CLI and loopback TCP contracts. Independent re-review accepted the scope checks and socket cleanup. The scope-switch wire oracle bounds bytes already submitted; it is not per-frame attribution. The hard-close timer is configured for 250 ms; the regression asserts a 2 s upper bound, not exact timing. The successful rerun does not establish that HTTP pooling caused the earlier timeout.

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
| CLI same-boot manually reopens the stream (no assertion of wire cursor or replayed output) | `stage4-cli.log` | Exit 0, 2/2, peak RSS 408,444,928 B |
| CLI wire resume and user-visible replay | `stage4-cli-wire.log` | Exit 0, 3/3, peak RSS 408,293,376 B |
| Real paused TCP reader and subsequent reconnect, red | `stage4-tcp-red.log` | Exit 1, reproduced false slow-consumer on the healthy second connection |
| Same TCP regression, green | `stage4-tcp-green.log` | Exit 0, 1/1, peak RSS 386,473,984 B |
| Updated SSE/CLI/scope/Web/diagnostics regression matrix (including a second successful TCP run) | `stage4-slow-matrix.log` | Exit 0, 58/58 across 9 files, peak RSS 449,318,912 B |
| Final Node 22 app/Web typecheck and build | `stage4-slow-build.log` | Exit 0, peak RSS 691,904,512 B |

Logs: `/tmp/fec-plan0.voJfnMtC/`.

## CLI wire and real slow-reader results

- [`cli-attach.test.ts`](../../../tests/integration/cli-attach.test.ts) drives the real readline loop; an HTTP request hook records initial `cursor=0` and the reconnect query with the opaque delivered snapshot ID (no Last-Event-ID header). It publishes one durable event while detached and checks the transcript contains its exact numeric sequence/payload exactly once after reconnect, followed by the same-boot snapshot. Unlike the earlier 2/2 run, this assertion does not use server status as a replay proxy.
- [`sse-slow-reader.test.ts`](../../../tests/integration/sse-slow-reader.test.ts) pauses a real Node HTTP response on `127.0.0.1`, paces each 12 KiB payload below the configured poll rate, and measures server `net.Socket.writableLength` (not a manufactured write failure). Limits: 64 KiB pending, 10 MiB received per connection, at most 700 events, 10 s per connection, explicit request/peer/server/runtime cleanup. Each frame is much smaller than the pending cap.
- Red: at 364 produced and 62,110 B queued, initial stream closed with `slow-consumer` and a contiguous prefix through 321. A healthy reader reconnecting with that actual last ID received 322–326 and another `slow-consumer` gap, no snapshot. The synchronous initial replay loop finished its batch before any write callbacks could release pending-byte credit.
- Green: initial replay now waits at the pending cap with a bounded retry, detects closure while waiting, and retains the snapshot captured before the first yield. In the measured run, the paused stream queued 62,110 B, delivered 321 contiguous events in 3,981,336 received bytes and an ID-less `slow-consumer` gap. The draining reconnect used the prior actual frame ID and received all 42 undelivered events in order (524,363 bytes including snapshot), without duplicate delivery or a new gap. The result is `done-offline` for this loopback scenario.

## Review blockers: scope fence and real socket cleanup

- Scope red (`stage4-scope-red.log`, exit 1): switch the context used by the running runtime after the first replay credit wait begins. The independent parser received all 15 old-world markers (184,320 payload bytes alone), while the real server socket had submitted just 62,314 total bytes before the switch. Thus delivery after the switch was not just draining already queued bytes. The fixed server checks a stream epoch derived from the runtime body identity plus connection/body epochs after each replay wait, before live polling and at every SSE write boundary. A scope change ends the old stream with only an ID-less, cursor-less terminal notice. Reconnect under the changed epoch takes the resync path. Old bytes already submitted to TCP cannot be revoked.
- Socket reds (`stage4-reclaim-red.log`, exit 1): with a continuously paused loopback response and actual queued TCP bytes, both slow-consumer and server-shutdown paths reported `closed` while the underlying server socket was still not destroyed and had emitted no `close` within 2 s. The fix stops writes, attempts graceful `end`, then destroys the socket after a 250 ms grace period; Fastify `preClose` initiates this before waiting for all sockets. `socket.close` settles pending reservations and releases capacity once. Error/abort enters the destructive cleanup path directly.
- `stage4-review-green.log`: exit 0, 4/4 before adding the explicit peer-abort case. The same-scope reconnect now also publishes an event during initial replay; the oracle checks ordered complete replay, the previously captured snapshot, then the new event. The abort case observes actual TCP `close`/`destroyed` and admission of a replacement at the one-stream cap. `stage4-review-build.log`: Node 22 app/Web typecheck and builds, exit 0.
- First broad rerun (`stage4-review-matrix.log`): 61/62; all 5 TCP cases passed, but the existing restart fixture hit the 5 s Vitest timeout during its multi-request case. The restart fixture now explicitly requests `Connection: close` to avoid pooled keep-alive during its independently closed runtimes; deadlines and byte caps are unchanged.

- Final supervised rerun (`stage4-review-matrix2.log`): exit 0, 62/62 across 9 files, peak RSS 442,322,944 B, no watchdog stop or owned survivors. The TCP replay delivered 321 initially, 43 on reconnect, and the independently published marker after the snapshot.

## Remaining coverage

This is one controlled paused-reader/reconnect, not a network load or multi-reader capacity benchmark. Browser/E2E and 360/768/1024 visual acceptance were not run. No real Minecraft, OS input or external network was used.
