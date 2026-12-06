# SQLite schema 5–8 / migration and cross-process scope audit — baseline 744f882

## Migration contract

`SQLiteStore` detects the durable `schema_migrations` ledger, refuses versions newer than the binary, enables WAL/foreign keys, and creates a timestamped `VACUUM INTO` backup before upgrading an existing file. Base schema plus versions 1–4 are established transactionally; versions 5–8 each run in their own transaction and record the version only after the step succeeds. A failing step closes the store and leaves the previous committed version/data available. Version 5 derives stable scope only from complete recorded context; unresolved rows remain unresolved. Version 8 quarantines executions/effects whose scopes are missing or contradictory.

## Red/verification cases

Added a real future-schema regression: a file stamped version 999 fails closed with `database-schema-too-new:999>8` and remains unchanged. Added independently opened file-backed stores containing two scopes; each scoped read returns only its own execution. Existing tests exercise v4/v7 upgrades, WAL-inclusive backup, injected mid-v8 failure/rollback, repeated reopen, readonly no-migration, recovery and scope-filtered control paths.

Node 22.23.4 single-worker targeted matrix: persistence (20), scope/data (13), atomic memory (2), quarry reopen (1), owner identity (7) = **43/43 passed**; typecheck and `git diff --check` passed. No product migration defect was found; no source fix was made. This is **done-limited** offline SQLite evidence; it does not prove Windows/real game or arbitrary external SQLite writers.
