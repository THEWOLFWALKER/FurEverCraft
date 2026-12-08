# B1/B2 independent acceptance fixture contract

This fixture contract targets future full isolation acceptance. [B1](b1-managed-volume.md) already has a limited local managed volume, and [B2](b2-fixed-canary.md) has a fixed trusted canary and admission-only protocol. Neither proves G1/G2 or enables general `exec`. The reusable helper is
[`tests/harness/isolation-fixtures.ts`](../../tests/harness/isolation-fixtures.ts).

## Fixture guarantees

- Per-run opaque values: host-only file, sibling-volume file, control file and process-env sentinel.
- Only temporary directories (`mkdtemp`); no real host secrets, no network, no installs.
- `assertNoSentinel(observed, fixture, where)` throws a fixed code containing the location and
  sentinel kind, never the canary value.
- `withIsolationFixture(prefix, run)` always cleans the temporary tree in `finally`.

## Required B1/B2 observations

- Positive: a real operation can use the declared volume and read-only toolchain.
- Negative: host sentinel file, sibling volume, control endpoint and env sentinel are unreachable
  from the worker/project; no host env/FD/credential inheritance.
- Resource limits, cancellation and whole-job-tree termination are observed from outside the
  worker; only recorded test PIDs may be signaled.
- Volume publish/export is compared byte-for-byte by an independent reader before and after the
  operation; a probe pass or a fixture echo is not proof of availability.
- Worker/job cleanup failures freeze the volume and report a fixed unavailable state; no host
  shell/cwd fallback is allowed.

## Non-negotiable distinction

`probeLinuxIsolation(...).status === 'prerequisites-present'` is **not** G1/G2 acceptance.
Until independent boundary tests pass, exec remains unregistered and unavailable.
