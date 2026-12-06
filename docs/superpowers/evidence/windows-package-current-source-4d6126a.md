# Windows offline package / current-source delivery audit — baseline 4d6126a

## Provenance and scope

Current HEAD is `4d6126a3b1fc07a8767943d775cbe33cf8daf37b`; the historical RC2 source commit is `9d2df8f801d5bf02aa360294334a245f79723824`. A path-scoped diff shows only the root README changed between that RC2 commit and current HEAD; packaging scripts, launcher, lockfile and Windows user guide are unchanged. The committed packaging contract exports a full immutable 40-hex commit into a fresh temp directory, rejects dirty/shared `dist` or `node_modules`, installs from lock, builds, reinstalls production dependencies, validates pinned vendor hashes and Windows x64 PE/ABI, and records source/lock/launcher/dist/native hashes in `BUILD-INFO.json`.

The user guide states what can be run directly: after verifying ZIP SHA-256 and fully extracting offline, double-click `Start offline test.cmd`; mode 1 runs local preflight + synthetic smoke + orderly shutdown, mode 2 runs diagnostics only. It explicitly says this is not Minecraft, does not use real input/screenshots/server/model network, uses an in-memory database, and requires Windows/Defender/organization-policy validation separately. No current-source RC3 ZIP exists or is necessary: producing one here would require pinned Windows vendor archives and still would not constitute Windows runtime testing.

## Red/green evidence

The Python manifest suite uses real temporary Git export, ZIP/TAR I/O, lock/version checks, synthetic PE architecture rejection, dirty-source isolation and payload hash assertions. Node 22 launcher/owned-child tests prove cleanup and fixed diagnostics; they do not claim Windows execution. `npm run typecheck` and `npm run build` passed; Node 22 targeted packager/launcher/CLI/diagnostics suite **36/36 passed**; Python packager tests **3/3 passed**; `git diff --check` passed. No release ZIP is present in the repository, so no checksum is presented as a current build artifact. Existing RC2 verification records the prior internal package checksum and limits; it is not relabeled as a current HEAD package.

Status: **done-limited** for reproducible packaging and user materials; Windows x64 execution, Defender/organization policy, and real offline double-click remain untested/external. No source or documentation defect requiring a fix was found.
