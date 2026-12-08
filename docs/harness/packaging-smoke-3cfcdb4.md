# Packaging smoke regression at 3cfcdb4

Status: `done-limited` for the local packaging smoke and independent Linux staging checks.
No ZIP/RC was assembled or uploaded. No real game, external model, desktop input or screen
capture was used. The [historical integration report](integration-e6d419c.md) corrects vendor
availability without changing its historical RED or backfilling a Windows result.

## RED at 3cfcdb4

A pristine `git archive 3cfcdb4` tree (local ABI127 `node_modules`, Node `v22.23.4`) reproduced:

```
npx vitest run --config vitest.config.ts --maxWorkers=1 --minWorkers=1 \
  tests/packaging/windows-offline.test.ts
```

Result: **1 failed / 3 passed**. The old launcher smoke expected `/status.inventory` to be `0`
before and `1` after a loopback `gather stone`; the current 3D body contract does not expose an
unversioned total from the slot-only TCP fixture. Direct launcher events were:

```
PREFLIGHT_OK
START_OK
DOCTOR_OK
SMOKE_FAILED
STOP_OK
```

The failing probe was `fixture-inventory-initial`; after a manual loopback message the execution
was `status: suspended`, `outcome: partial`, `reason: inventory-delta-unconfirmed`. This was a
fixture/expectation regression, not a `package.py` failure.

## Fix

- `packaging/windows-offline/launcher.mjs` now has two separate proof sources:
  - Public `smoke` uses the supported simulated-3D body through the official
    `createRuntime` + `createControlServer` composition with a local scripted model. It requires a
    current successor frame with both `body.revision` values valid canonical non-negative decimal
    sequence strings and strictly increasing (missing/invalid/non-advancing fails), inventory
    `0 -> 1`, a `gather_blocks` execution with `status: succeeded` / `outcome: confirmed`, and a
    confirmed effect whose evidence contains `inventoryDelta: 1` and `inventoryEvidence: complete`.
  - `SMOKE_OK` is emitted only after `stop()` returns `clean` and `STOP_OK` has been written; uncertain,
    throwing or forced cleanup paths emit only the stop failure code and no success.
  - The existing TCP loopback relay remains a separate check. `fixtureIo.slotOnly()` sends the
    same ordinary message and the test asserts `status: suspended` / `outcome: partial`,
    omitted/unknown total inventory, and **no** confirmed effect. Partial is never accepted as
    success.
- `packaging/windows-offline/launcher.d.mts` declares `harvestIo` and `slotOnly`.
- English and Chinese launcher guidance now names the successor/inventory/effect proof and says
  partial/unknown harvest does not succeed.
- `packaging/windows-offline/verification.md` records the failure comparison and the split.
- `docs/user-testing/windows-offline.md` and the Chinese/English menu are synchronized: mode 1 is
  in-process synthetic-3D harvest, mode 2 is read-only local CLI.
- The staged HTTP regression tests deliver real responses with a deleted, invalid or non-advancing
  `body.revision`, plus normal simulated-3D harvest versus slot-only TCP `partial/unknown` contrast.

## Targeted and integration verification

Candidate: `/home/orca/fec-candidate-3cfcdb4` (`git archive 3cfcdb4` plus only this package's files;
no R1/R2 in-flight source). Fresh local ABI127 dependencies; app/web built in-tree.

| Check | Result |
|---|---|
| `tests/packaging/windows-offline.test.ts` | **7/7 passed** |
| `npm run typecheck` | **PASS (0)** |
| Full offline, one worker | **132 files passed; 1188 passed, 14 skipped** |
| Local headless Chromium E2E | **5/5 passed**, 16.1 s |
| Python packaging unit (`test_windows_package.py`) | **3/3 passed** |

The 14 skips are the Windows-only `tests/windows/helper-dryrun.test.ts` cases on Linux. These are
candidate results based on `3cfcdb4`, not results for the combined tree after R3.

## Independent staging review and handoff

On Node `v22.23.4`, a fresh fixed-base source export plus the frozen launcher, declarations, tests
and shipping README built successfully and passed the seven launcher cases. The real `package.py`
`stage()` copied the launcher and README byte-for-byte into a temporary distribution directory with
no source tree; only the staged SQLite addon was replaced with its Linux build after validating the
Windows PE. From an unrelated cwd, the staged runtime returned `STOP_OK → SMOKE_OK` for success.
Deleting or invalidating either HTTP revision, or returning an unchanged/regressing successor,
produced `SMOKE_FAILED` and no `SMOKE_OK`; invalid initial revisions sent no action. Forced,
uncertain, throwing, and stop-report-write failures all returned false without `SMOKE_OK`.

`not-done` for combined-tree acceptance: from the exact post-integration commit in a clean trusted
path, run typecheck and build, Web build, the full offline suite with one worker, then local headless
E2E and Python packaging tests serially. Record these apart from the pre-R3 candidate counts. No ZIP
assembly or Windows execution is included in that handoff.

## Vendor pins

The fixed inputs are present at `/tmp/fec-windows-inputs.NMlUls1Q/` and match the pinned SHA-256:

- `node.zip` `cbc74b5e0982c9dbb41525fd8fb5dcd32fbee237863f7829072f4639a1ce5f20`
- `sqlite.tgz` `d279ce668f5714ce78798f8743b85474a057bf7d1d6284884244c2898572f6d9`

`package.py --help` works and its Python tests pass. Actual Windows ZIP assembly was **not
scheduled in this round**, not missing: no output/RC was created and no upload was attempted.

## Boundaries

- `done-limited`: simulated body plus injected scripted model; not real Minecraft or a Windows host.
- No Windows launcher execution, actual ZIP install, real game, external API, desktop input,
  screen capture, or R1/R2 tree.
- Public smoke uses the formal local runtime/control API; it does not fabricate inventory totals or
  treat the slot-only TCP projection as complete.
