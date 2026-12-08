# Independent integration evidence · e6d419c

Status: `not-done` integration acceptance. This report records fresh runs at the fixed SHA; it is
not a release approval. No RC was built or uploaded, no shared `PROGRESS.md`/index was modified,
and no MC, external API, desktop input, screen capture or real browser target was used.

## Source and environment

- Commit: `e6d419c3283ce9ee73ccabefd6127a54f050f76a`.
- Source: `git archive e6d419c` exported to a clean temporary tree, excluding the in-flight R1/R2
  working tree. Dependency install was a local copy of the existing ABI127 `node_modules`
  (`npm ls --depth=0` exit 0, locked top-level versions present); no `npm ci`/network was run.
- Tree used for the final run: `/home/orca/fec-integration-e6d419c` (trusted ancestor path).
- Runtime: Node `v22.23.4`, `process.versions.modules=127`; `better-sqlite3` loaded and executed
  in-memory successfully.
- Resource precheck: 15 GiB RAM available, 9.1 GiB free disk, 8 cores; Chromium/Playwright
  browsers already installed. Runs were sequential with one worker; no other heavy Harness/MC
  suite was started during this run.
- Python 3.11.2; no package downloads or external services.

## Results

| Check | Result | Evidence |
|---|---|---|
| Node 22 / ABI 127 | PASS | `v22.23.4`, modules 127, SQLite `SELECT 1` |
| App `npm run typecheck` | PASS (exit 0) | 13 s |
| App `npm run build` | PASS (exit 0) | 9 s |
| Web `npm run test:web` (tsc + Vite build) | PASS (exit 0) | 4 s |
| Python packaging unit suite | PASS 3/3 | `tests/packaging/test_windows_package.py`, real ZIP/TAR/PE staging fixtures |
| Full offline suite, single worker | **1 failed / 1157 passed / 14 skipped** (128 files: 127 pass, 1 fail) | 264.6 s |
| Local Chromium E2E | PASS 5/5 | 15.8 s, headless, screenshots/video/trace off |
| Actual Windows ZIP build (`package.py`) | Not run | No ZIP/RC was assembled or uploaded; see vendor-input corrigendum below. |

The 14 skipped tests are the Windows-only `tests/windows/helper-dryrun.test.ts` cases on this
Linux runner. No tests were deleted, weakened or silently converted to success.

## Product failure: packaging launcher smoke is stale for the 3D body

Running the full suite at e6d419c leaves exactly one failure, independently reproducible both in
the clean tree and the normal workspace:

- `tests/packaging/windows-offline.test.ts:12` expects `runChecks('smoke', …)` to return true.
- `packaging/windows-offline/launcher.mjs:144` checks `before.inventory !== 0`. The current
  `/api/v1/status` response for the 3D adapter omits `inventory` when the current frame has no
  complete inventory sample; in the loopback-player smoke it is `undefined`. The probe therefore
  stops with `fixture-inventory-initial` after `START_OK`/`DOCTOR_OK` (`START_OK`,
  `DOCTOR_OK`, `SMOKE_FAILED`, `STOP_OK`).
- Even if that field were ignored, line 148 expects `after.inventory === 1` and a `gather_blocks`
  execution with `outcome: confirmed`, `status: succeeded`. A real local smoke at this SHA yields
  execution `status: suspended`, `outcome: partial`, `reason: inventory-delta-unconfirmed`; the
  loopback-player fixture does not provide a complete inventory sample for the 3D contract.

Precise ownership/next task: packaging-launcher fixture/test owner must reconcile the smoke with
the current 3D body contract (use a supported observation/inventory sample and a fixture that can
legitimately confirm the gather, or have the product owner intentionally re-expose a documented
inventory field). This must not be repaired by accepting `undefined`/`partial` as success. The
failure is **not** in `package.py`; Python staging/archive logic tests pass.

## Environment-only failures (not product)

The first full run was executed under `/tmp/fec-integration-e6d419c` and showed four failures:
the packaging failure above plus three B0 trusted-path tests. The B0 loader correctly fails closed
because `/tmp` is a world-writable ancestor; moving the identical archive tree to
`/home/orca/fec-integration-e6d419c` made all B0 tests pass. This classifies those three as an
environment/support-boundary failure, not a product regression.

## Browser E2E

`npx playwright test --config playwright.config.ts --workers=1` passed 5/5 from the trusted clean
tree. It used only the test-owned local Fastify/fixture pages and headless Chromium, with
screenshot/video/trace disabled. No real desktop, game, remote URL or external network was used.

## Not covered

- Actual Windows offline ZIP assembly and Windows launcher execution were not run. Vendor-input
  corrigendum: the fixed Node `v22.23.4` win-x64 and better-sqlite3 `node-v127` win32-x64 inputs were
  independently located and both pinned SHA-256 values verified in the [later packaging review](packaging-smoke-3cfcdb4.md#vendor-pins).
  The earlier absence claim is not a blocker. Neither round assembled or uploaded a ZIP/RC.
- Real Minecraft server/client, external model API, desktop input/screen capture.
- R1/R2 in-flight working tree; the clean archive intentionally excludes it.
- Packaging launcher smoke failed at this SHA; its [later synthetic fixture fix and evidence](packaging-smoke-3cfcdb4.md) do not change the historical test result or prove real 3D inventory support.

## Artifacts

Run logs are retained in the temporary tree at
`/home/orca/fec-integration-e6d419c/integration.log` and `trusted-full.log` / `trusted-e2e.log`.
They are not staged or published.
