# B0 · Linux isolation capability probe (read-only)

Status: `done-limited` for the B0 probe/self-check contract only; **exec remains not done and
unregistered**, and no isolation backend has been accepted.

## What B0 actually provides

- `src/adapters/workspace/linux-capabilities.ts` exports `probeLinuxIsolation(options)`.
- The probe is pure/read-only: it parses an operator-provided trusted host declaration and returns
  a bounded `IsolationCapability`. It does **not** spawn a project or host command, import project
  code, open sockets, install/download anything, modify the host, or register a tool.
- Required checks: Linux platform, trusted config, isolation primitives, read-only/immutable
  toolchain declaration, closed communication, job resource limits, whole-tree reclamation.
- Stable first unavailable reason is always `isolation-backend-unavailable`.

## Dependency evidence vs isolation proof

The probe deliberately separates these:

| Field | Meaning |
|---|---|
| `status: prerequisites-present` | The trusted declaration lists every required primitive. |
| `proof: none` | No boundary observation has been made. |
| `verification.g1/g2: not-run` | G1/G2 are not passed by this probe. |
| `exec.registered: false` / `exec.available: false` | Exec stays unavailable even when prerequisites are present. |

`tests/unit/harness-linux-capabilities.test.ts` covers each missing feature independently,
the bounded single-fd loader cases, and zero process-spawn imports. A future B1/B2 boundary suite must still prove the actual
host/sibling/env/control isolation behavior before exec can be registered.

## Trusted local declaration

The CLI accepts only an operator-chosen local file; no HTTP or model input can set it. Example
shape (synthetic values only):

```json
{
  "version": 1,
  "backend": "linux-namespaces",
  "declaration": "host-declaration",
  "features": {
    "userNamespaces": true, "mountIsolation": true, "pidIsolation": true,
    "networkIsolation": true, "seccomp": true, "closedCommunication": true,
    "resourceLimits": true, "wholeTreeReclamation": true
  },
  "toolchain": { "readOnly": true, "immutable": true }
}
```

## Trusted-path loader boundary

The declaration loader is fail-closed with a fixed `isolation-config-invalid` result:

- Linux only; unsupported platforms return the fixed invalid code.
- Raw input containing a `..` path component is rejected **before** any lexical normalization;
the loader then opens exactly the normalized path that it validated (not the raw string). This
prevents `safe/jump/../input` from following `jump` before `..` is interpreted.
- At most **16 KiB** (UTF-8 bytes) read; exactly 16 KiB is accepted, 16 KiB + 1 is rejected.
- One `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` handle is opened; `fstat` on that same descriptor checks
  regular file, no group/other write and size before any read. Reads are capped at limit+1 sentinel
  bytes, so a file that grows after the stat cannot be read without bound.
- FIFO, device, directory and other non-regular final objects are rejected before read; symlink
  final objects are rejected by `O_NOFOLLOW`; a regular-file→FIFO/symlink swap is rejected.
- Every ancestor must be a directory, not a symlink, owned by the current UID or root, and not
  group/other writable; a symlinked ancestor, an ancestor owned by another untrusted UID, or a
  path under a world-writable directory (e.g. `/tmp`) fails closed. The file itself must also be
  owned by the current UID or root.
- The fd is closed in `finally`; no path, content or raw exception is printed.
- The same-UID/root operator is outside this file-authorization threat model. Remote or arbitrary
  mounts are not supported as isolation proof; without the trusted ancestor conditions the loader
  fails closed rather than falling back.

Boundary tests use only owned temporary fixtures: small file, exactly limit, over limit, grown file,
writable file, final symlink, regular→FIFO/symlink swap, FIFO, directory, ancestor symlink, raw
`safe/jump/../input`, missing file and an untrusted `/tmp` path. Formal CLI runs have a 5 s
kill/reap timeout. The three real-CLI controls are: normal `safe/input` accepted, direct
`other/input` under a 0777 ancestor rejected, and raw `safe/jump/../input` rejected.

## Formal read-only entry

```bash
node dist/cli/agent.js doctor
node dist/cli/agent.js doctor --isolation-config <operator-local-file>
```

The JSON output contains only fixed capability/check fields, `config.loaded`, and the stable reason.
It never contains the config path, environment values, host names, secrets or raw errors.

Negative example under Node 22 (no trusted declaration):

```json
{"ok":true,"doctor":{"exec":{"registered":false,"available":false,"reason":"isolation-backend-unavailable"},"isolation":{"status":"unavailable","reason":"isolation-backend-unavailable","prerequisitesPresent":false,"proof":"none","exec":{"registered":false,"available":false,"reason":"isolation-backend-unavailable"},"verification":{"g1":"not-run","g2":"not-run","note":"probe pass is not boundary acceptance"}},"config":{"loaded":false}}}
```

With all declared features present, `status` becomes `prerequisites-present`, but `proof` stays
`none`, `exec` stays unavailable/unregistered, and G1/G2 stay `not-run`.

## B1/B2 reusable fixture contract

`tests/harness/isolation-fixtures.ts` creates per-run temporary canaries (host file, sibling
volume file, control file, process env) and a cleanup contract. Boundary tests must:

1. exercise a real positive operation inside the declared volume/toolchain;
2. call `assertNoSentinel` on worker stdout/stderr, control replies and exported bytes;
3. record and signal only the worker/job PIDs spawned by the test;
4. clean every temp tree in `finally`;
5. never use real host secrets or report a probe pass as G1/G2 success.

See [b1-b2-acceptance-fixture.md](b1-b2-acceptance-fixture.md).

## Not done

- No `exec` registration/tool; runtime still reports `exec.available=false`.
- No real namespace/VM backend, read-only image, job broker, resource limits or tree reaping.
- [B1](b1-managed-volume.md) already delivers a limited operator-only managed volume/import-export on supported local ext filesystems. [B2](b2-fixed-canary.md) already delivers a fixed trusted rootless canary and admission-only protocol. Neither is a qualified project worker or full G1/G2; general `exec` remains unimplemented.
- A trusted declaration is dependency evidence, not an acceptance result.
