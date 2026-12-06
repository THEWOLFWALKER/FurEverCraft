# Real Minecraft 26.3 observer/codec/projector readiness audit — baseline 094959b

## Implemented offline boundary

The raw relay forwards arbitrary client/server bytes without protocol termination; observer taps are isolated from forwarding. Optional handshake rewrite parses only the first handshake frame, rewrites configured target host/port, and forwards later bytes unchanged. Malformed handshakes, unsupported next states, size/time limits and upstream failures close the session rather than rewriting or guessing. Framing/decompression is bounded and session-scoped; gaps retire projection state. IPC and observer events carry session/epoch identity.

The candidate observer/projector is read-only and explicitly cannot grant control. `ProtocolBodyProjection` requires matching scope, registry epoch, session/body epochs and sequence; unknown packets/domains or invalid events invalidate/degrade the projection. Version profile pins Java 26.3 metadata (protocol 777/data 5023) but remains `candidate`; availability requires installed matching codec data, verified manifest and `available` status. Missing/mismatched data fails closed.

## External gate

The installed offline protocol fixture is deliberately legacy (`minecraft-data` 1.20.4/protocol 765) and is not 26.3 evidence. No 26.3 JAR, real corpus, live Java client/server, or external asset was downloaded or run. Real 26.3 codec/projector compatibility, item components, encrypted/authenticated session behavior and physical client observations remain **blocked-external / not-done**.

## Regression evidence

Node 22.23.4 targeted bridge/framing/relay/observer suite: **53/53 passed**; typecheck and `git diff --check` passed. Tests cover arbitrary invalid bytes forwarded byte-for-byte, observer failure isolation, fragmented legacy fixture decode, unknown packet/phase rejection, malformed/unsupported handshake rejection, handshake-only rewrite, bounded backpressure and explicit projection gaps. No implementation or documentation overclaim was found; no source change made.
