# Knowledge importer / research evidence boundary audit — baseline 3f644a1

Reviewed `src/autonomous/mcmeta-import.ts`, CLI `knowledge:import`, SQLite publish/activation and the committed research manifest/recheck files. The manifest has 30 declared sample entries and directory observations reporting 3,344 facts/files as research coverage; those counts are not treated as imported facts when the raw local directory is absent.

## Verified contract

- Manifest paths, SHA-256 shape, duplicate/unsafe paths, recheck mismatches/conflicts and JSON read/size failures fail closed.
- Every declared sample is resolved under the supplied local root and hashed before parsing. Missing or changed bytes produce a failed import with no facts. Parse/reference/tag integrity gates are checked before facts are returned.
- A failed import cannot become a release: `knowledgeReleaseFromImport` rejects non-imported results. `--publish` first validates/imports, then acquires the existing mutable utility owner and atomically publishes/activates through SQLite. A held owner rejects publication; no runtime database is modified by validation-only mode.
- Publish reruns preserve immutable release content and reject changed source bytes. Queryable release rows are read-only inspected in tests.
- The committed 30-file manifest/recheck parses successfully, but an empty local root yields 30 missing files, null imported counts, zero facts, and `externalSampleImport: not-run`. No external data was downloaded or published.

## Evidence

Node 22.23.4, one worker: importer boundary, knowledge service, and memory knowledge regression tests **31/31 passed**; typecheck and `git diff --check` passed. Existing tests cover malformed hashes, unsafe paths, recheck mismatch, missing/changed files, no-fact failures, tag cycles, missing reference coverage, owner refusal, immutable republish, and empty-root 30-file/3,344-coverage behavior. No runtime/browser/Windows/owner/CAS/workspace changes were made. No concrete overclaim or invalid gate was found, so this is a done-limited audit/evidence package rather than an importer refactor.
