# Workspace prototype / formal ToolRouter boundary — baseline c7e7a56

## Contract audit

`WorkspaceToolRegistry` is an isolated read/search prototype with explicit root, quotas, cancellation, audit events and network/shell/write disabled. The formal `ToolRouter` has a closed `argsByTool` schema and switch-based invocation; its provider tool loop only invokes names represented by that schema. No `workspace.read`/`workspace.search` definitions, stable root/account scope contract, admission policy, or ActionGateway/Executor integration exists in the formal path.

## Red boundary test

A real `ToolRouter` invocation of `workspace.read` with a valid prototype root returns `unknown-tool`, and the prototype audit remains empty. This proves the module's presence cannot bypass the Router or provider loop. Existing router/integration tests continue to prove malformed/unknown tools fail closed and normal body tools retain their gates.

Therefore production ToolRegistry/agent execution integration is **not-done**. No direct wiring was added: inventing a tool schema or root/account ownership contract would weaken existing ToolRouter/gates and could permit cross-scope filesystem access. The prototype remains limited to local, explicit-root tests and does not claim production capability.

Node 22.23.4 single-worker targeted suite: workspace boundary, assembly/tool-router regressions, provider tool loop and production integration **75/75 passed**; typecheck and `git diff --check` passed. No browser/Windows/doctor/knowledge/CAS/action/continuation changes.
