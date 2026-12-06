# Workspace tools safety — baseline 82324e4

**done-limited prototype:** `WorkspaceToolRegistry` exists as an offline read-only class, but grep confirms it is not registered in the production `ToolRegistry`/agent execution path. This package therefore improves and tests the prototype contract only; it does not claim the agent can invoke workspace tools in production.

## Contract

The registry resolves a configured root once. Reads accept only relative paths whose point-in-time realpath stays inside that root, reject traversal/symlink escapes/non-files/read failures and enforce a per-file byte quota. Search walks directory entries with file/byte/depth/match budgets. Unknown or permission-like directory/read/stat failures are fail-closed for that entry and audited, while valid sibling entries continue. Symlink escape entries are audited and skipped. Writes remain explicitly unavailable. The walk is ordinary `readdir` + `stat` + `readFile`, not an atomic `openat` capability: concurrent rename/unlink or symlink replacement can race the checks, and hard-link/file-system mount identity is not promised.

## Red → green evidence

- RED characterization added a broken directory-entry case and initially failed because the walk returned success without auditing the unreadable entry. Existing prototype tests covered traversal, symlink escape, budgets, cancellation and oversized files.
- GREEN changed only the walk’s entry handling: `readdirSync` failures are isolated and audited; unresolved/outside entries are audited and skipped; sibling files remain searchable; stat/read failures continue per-entry. No production ToolRegistry wiring was invented.
- Node 22.23.4 typecheck and single-worker focused regressions: workspace, assembly review and restored-truth guards **46/46 passed**; `git diff --check` passed. No game, browser, real OS input, or external gate used. Full repository suite not claimed.
