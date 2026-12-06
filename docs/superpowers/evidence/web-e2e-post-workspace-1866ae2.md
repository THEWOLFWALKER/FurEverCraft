# Web/HTTP browser E2E after workspace note — `1866ae2`

**done-limited**. Local synthetic loopback only; no game, Windows, external network/provider, OS input or screen capture.

- Preflight: Node `v22.23.4`, Playwright `1.64.1`, `UV_THREADPOOL_SIZE=1`, one browser worker; browser tests were run serially.
- Full Playwright suite: **5/5 passed**. Three existing control-flow tests passed (pairing/status, execution/effects/cancel/pause/SSE, CLI/browser shared owner). Existing tab-contrast geometry/visual assertions passed at **360, 768 and 1024 px**; this is DOM/computed-style geometry and contrast, not screenshot comparison.
- New workspace-note Web regression passed: paired browser reaches live simulated status and ordinary executions; no workspace-note command/tool/note text is exposed in the Web UI or ordinary status/executions responses; page has no runtime errors, no cross-origin requests, and no horizontal overflow.
- Initial RED during test authoring was a stale selector expecting an `Executions` heading; the UI uses a metric/section structure, so the assertion was corrected to the actual `Runtime status` heading. No product code was changed for this test.
- `npm run test:web` (TypeScript + Vite) passed before browser runs. No screenshot/visual-diff run was applicable; no workspace-note Web UI exists, so its feature is verified at authenticated HTTP/CLI layers rather than exposed as a Web control.
- RC3 remains outside the repository and unchanged; this source/Web test does not update it.
