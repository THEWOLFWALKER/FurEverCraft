# Windows helper / OS input / body boundary audit — baseline cb2022e

## Offline safety contract

`ClientBridgeProfileSchema` defaults `allowOsInput`, `allowScreenCapture`, `allowMinecraftUpstream` and auth off. Composite bridge action methods require explicit profile gates, a configured helper and current window/control evidence; no helper or failed evidence cannot produce a successful input result. `client-offline` requires paired loopback control and remains unarmed without verified body/input readiness. Loopback/simulated fixtures use fake sinks and do not claim desktop input.

The helper driver uses bounded JSONL request deadlines, bounded stdout/stderr diagnostics, request-id matching, no automatic retries for input, epoch/generation/monotonic command-sequence fences, deduplicated command IDs, full replacement held-input pulses, focus/visibility checks and release-before-shutdown. Helper process exit revokes control. BridgeService revokes admission before helper release; hanging/failed release or forced shutdown reports `releaseUncertain`/errors and does not report clean cleanup. Runtime shutdown records uncertain interlock and does not clear ownership on unverified cleanup. Diagnostics sanitize helper details and secrets.

## Evidence and boundary

Node 22.23.4 targeted helper/authority/shutdown/doctor/launcher suite: **53/53 passed**; typecheck and `git diff --check` passed. Tests cover default-disabled gates, missing/invalid helper responses, expired tokens/leases, focus loss, duplicate requests, process exit, watchdog/timeout, release uncertainty, forced shutdown, fixed diagnostics and owned-child cleanup. No real SendInput, desktop capture, Windows process or Minecraft game was run; native helper/OS behavior remains **blocked-external**, while the offline safety contract is **done-limited**. No source change was needed.
