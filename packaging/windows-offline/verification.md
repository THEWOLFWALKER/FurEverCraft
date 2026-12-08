# Windows x64 offline test kit — verification record

## Evidence checked on the build host

1. **Provenance / ABI.** Node.js v22.23.4 official Windows x64 ZIP matched the official SHA-256. The official WiseLibs `better-sqlite3` 11.8.1 Windows x64 Node ABI 127 release archive matched byte-for-byte between the browser download URL and the GitHub API asset URL (asset ID 221343434). No publisher digest for that older npm addon release is present in the GitHub metadata; the matching official downloads establish the local pin, not independent signatures. Both extracted files are x64 Windows PE32+ (the addon is a DLL). No Linux native file went into the ZIP. Node and the better-sqlite3 NPM package include their licenses. Runtime dependency payloads from a lockfile-driven `npm ci --omit=dev --ignore-scripts` preserve all included notices. The source tree has no root license; see the delivery guide for the internal-use limitation.
2. **Archive.** `FurEverCraft-offline-win-x64.zip` SHA-256 `04e4547991d08cd5ed3ef13f2efc72838dde427b923da2352a580e551ab65881`; 8,203 archive entries; 182 installed runtime packages. ZIP CRC, x64 PE headers, Windows-safe unique (case-insensitive) names, CRLF launch script, expected files and embedded native SHA-256s verified. `node.exe` SHA-256 `dccc52de28d8df2ee22d2062424f8c563070d95d8ad70c54c4bf01d590dec14f`; `better_sqlite3.node` SHA-256 `7a2cee9d8895086d23e19a32299abc619d4fa1e3d0dc4c842e268d6905f35ecf`.
3. **Launcher.** The actual Linux-built CLI path first failed the packaging integration at shutdown, then passed with the real accepted/closed/cleanup receipt and connection-close behavior. The Linux Node 22.23.4 launcher test exercised the actual loopback CLI and local Linux SQLite, doctor gates, confirmed synthetic stone collection, HTTP quit and exit 0. Deadline and unknown-outcome code do not clear locks or kill processes by name; mocked failure-path checks prove a doctor failure is logged as a fixed code and triggers a stop attempt. Unit evidence: 4 Vitest cases (one worker), 1 Python PE test, `npm run build` and `npm run typecheck` passed.
4. **Acceptance boundaries.** No Windows host or Wine available. `unshare -n true` failed with `Operation not permitted`, so no kernel-enforced no-egress run is claimed. Actual Windows double-click, DLL load, endpoint protection and true no-internet smoke/doctor/stop must be checked on a Windows x64 target; see the included README. No real game, browser, desktop input, paid API, traces or durable databases were used. Development-time artifact downloads and npm staging are not target steps.

## 2026-12-09 — post-3D body smoke regression

The public smoke no longer treats the legacy slot-only TCP loopback wire count as total inventory.
It now runs the supported simulated-3D body through the official runtime/control-server composition
and requires a current successor frame, inventory `0 -> 1`, a `gather_blocks` execution with
`status: succeeded` / `outcome: confirmed`, and a confirmed effect whose evidence records
`inventoryDelta: 1` and `inventoryEvidence: complete`. The existing loopback TCP relay is retained
as a separate check and must report the harvest as `partial` / unknown with no confirmed effect.

Failure comparison used at 3cfcdb4: the old launcher stopped at `SMOKE_FAILED` with
`fixture-inventory-initial` because `/status.inventory` was absent; after a manual message the
loopback execution was `suspended` / `partial` / `inventory-delta-unconfirmed`. The new split test
first reproduced that RED, then the full simulated-3D smoke and the separate slot-only relay test
both passed. English and Chinese launcher guidance now describe the successor/inventory/effect
proof and the no-success rule for partial/unknown harvests.

The vendor pins were subsequently verified present at `/tmp/fec-windows-inputs.NMlUls1Q/`
(`node.zip` SHA-256 `cbc74b5e…`, `sqlite.tgz` SHA-256 `d279ce66…`). No ZIP/RC assembly was
scheduled in this round, so this is not recorded as missing inputs.

中文对照：旧 smoke 把 slot-only TCP 的线包当总库存，3cfcdb4 上失败于 `fixture-inventory-initial`，随后采集为 `partial/inventory-delta-unconfirmed`。新 smoke 用受支持的合成三维体，要求后继完整帧、库存 `0 -> 1`、执行 `confirmed/succeeded` 与效果回执（`inventoryDelta: 1`、`inventoryEvidence: complete`）同时成立；TCP 中继另测，明确断言 partial/未知且无 confirmed effect，不把 partial 当成功。

### 2026-12-09 false-green corrections

- The public smoke now parses both `body.revision` values as canonical non-negative decimal sequence
  strings before comparing them. Missing, non-canonical, unsafe or not-strictly-increasing revisions
  fail with `fixture-body-sequence`; `Number(undefined) <= Number(undefined)` can no longer pass.
- `SMOKE_OK` is deferred until `io.stop()` returns `clean` and the `STOP_OK` report line is written.
  A successful smoke followed by an uncertain cleanup or a cleanup throw emits `STOP_UNCERTAIN` (or
  the forced/uncertain code) and never emits `SMOKE_OK`; the overall check is false.
- New tests use a real local HTTP server for staged deleted/invalid/non-advancing revision
  payloads, and compare a normal simulated-3D harvest with the separate slot-only TCP
  `partial/unknown` relay. No field is mocked at the validator boundary.
- `docs/user-testing/windows-offline.md` and the Chinese/English menu are synchronized: mode 1 is
  in-process synthetic-3D harvest, mode 2 is read-only local CLI.
