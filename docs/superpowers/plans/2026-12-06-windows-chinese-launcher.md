# Windows Chinese Offline Launcher Implementation Plan

> **For agentic workers:** Use executing-plans; no commit or artifact publication in this task.

**Goal:** Make the shipped offline launcher discoverable and usable in Chinese without depending on CMD interpreting Chinese script text or commands.

**Architecture:** A Chinese-named ASCII CMD entry selects Chinese presentation in the same bundled Node launcher. Use the existing probe/fixture/cleanup implementation; only self-check exits before the child can start. Package both named entries from the exported source and record each hash. A prose-only translation would not supply a double-click path; a separate GUI would duplicate the launch and cleanup contract.

**Tech stack:** CMD, bundled Node 22.23.4, Python packager, Vitest/unittest.

- [x] RED: run stage with real repository launchers and synthetic pinned PE archives; require both staged entries and Chinese hash; launch the staged Node target from a Unicode/space path with ASCII menu input. Require actual Chinese menu and no side effects on Enter.
- [x] GREEN: localize console guidance only, preserve existing English entry/numbers and fixed shareable reports; add preflight-only mode; record new entry SHA in manifest. Retain existing stage/child/safety regressions.
- [x] Verify Linux Node22 typecheck/build, packaging Python/Vitest and whitespace; document Windows execution unverified, inventory only original pinned vendor archives, and do not create a ZIP from dirty source or touch RC2.
