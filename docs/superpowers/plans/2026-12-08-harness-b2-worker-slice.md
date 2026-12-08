# Harness B2 worker slice Implementation Plan

> **For agentic workers:** use executing-plans inline; each row has a single-worker RED/GREEN gate.

**Goal:** Exercise a real, fixed rootless Linux canary and provide a fail-closed job admission contract without advertising arbitrary project exec.

**Spec:** [Independent Harness](../specs/2026-12-08-independent-agent-harness-design.md), [approved B2](2026-12-08-independent-agent-harness.md#b--真实-linux-文件命令隔离底座), and [B1 handoff](../../harness/b1-managed-volume.md#b2-交接not-done).

1. `broker-protocol.ts` / `harness-b2-protocol.test.ts`: host-issued object capability; bind owner/workspace/generation/op/epoch/deadline, snapshot exact lease, atomic one-shot claim, monotonic control replies, bounds, revoke and stale rejection. Separate native output from project output.
2. `native/harness/linux/isolation-canary.c` / `harness-linux-boundary.test.ts`: source-built fixed static canary only, never executable bytes/argv from workspace; test real namespaces, read-only trusted image, separated size/inode-limited tmpfs workspace, descriptor/environment closure, no network, and no host/other-volume/control paths. Outside-process test on temporary canaries. No setup changes. Observe timeout separately from general tree guarantees.
3. `linux-worker.ts`: B1 identities from host only, compare current identity to active lease, never dispatch project from the currently unsupported runner. Missing cgroup is explicit zero-spawn evidence; even configured cgroup is not proof. Record what future qualified-runner gate must establish and keep model exec unregistered.

**Review focus:** stale generation/owner, malformed replay or oversized controls, child FD inherited surreptitiously, chroot and mount cleanup, resource/recovery semantics not implied by a fixed binary. Do not modify B0/shared CLI/B1 implementation from this slice; integration owner records evidence. Do not install or escalate.

## Next offline packages (not gated on cgroup availability)

- [ ] **Trusted B1 identity bridge first** — a host-only adapter between identity issuer and B1. Bind workspace/generation to a bounded read-only preparation under the real B1 inode lease; ensure stale/other-volume IDs, source rebind, owner/epoch loss and concurrent import refuse or produce an independently validated private snapshot. No writable directory descriptors, raw model paths, arbitrary process spawn or registration. Verify via two B1 operator processes and synthetic host/sibling canaries; never turn a bare `inspect` response into a lease. Leave job volume commit/witness unimplemented.
- [ ] **Independent R1 keyword** per [rev20 plan](2026-12-08-independent-agent-harness.md#r--独立检索工作包rev20不阻塞-b不接在途-mc-源) — scoped immutable local corpus, default-off neutral `search → read`, fixed query/page/byte bounds and cited entry ID; no dependency on Minecraft implementation or project executor. Prove unrelated scope noninterference and schema/registration default-off.
- [ ] **Independent R2 context/disclosure** after R1 — permission/version/UTF-8 envelope filters, dedup/citations, explicit `knowledge` category on each provider round. Test with loopback/fixture only; lack of this grant means zero retrieval payload sent even with older history grants. Remote embeddings and vectors remain out of scope.
- [ ] **Qualified Linux runner only** — independent real worker/tree limits/cancellation on eligible v2 delegation; do not treat offline bridge or namespace canary as G1/G2. On absent or insufficient actual delegation project spawn stays zero.
