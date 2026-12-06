# FurEverCraft v0.3 Offline Closeout Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 收口所有不依赖真实 Minecraft 客户端/服务器的 v0.3 工程与验收，并把真实环境缺件记录到可复现的最终审计中。

**Architecture:** 保持原有 Router→Executor→ActionGateway→Skill→Motor/BodyPort 链路；只补能由离线夹具观察到的失败边界，不把 synthetic candidate 提升为可信身体。所有阶段通过正式 HTTP/CLI 或真实工厂装配验证，并用独立 SQLite/输入接收端核对副作用。

**Tech Stack:** Node 22.23.4, TypeScript, Vitest single-worker, Fastify loopback HTTP, SQLite/better-sqlite3, Vite Web build.

**Spec:** `docs/design/v0.3-implementation-handoff.md`, `AGENTS.md`, `PROGRESS.md`.

## Global Constraints

- 不启动 Minecraft 客户端或服务器，不下载游戏 JAR/资产，不执行真实键鼠输入，不启动浏览器，不调用付费模型 API。
- 原版 Java 客户端仍是唯一生产身体；synthetic/simulated/fixture 只能标为 `done-limited`。
- 每个新缺陷先有真实可观察红测，再做最小修复；不能用恒成功脚本或自证投影代替独立证据。
- 测试使用 Node 22、`UV_THREADPOOL_SIZE=1`、Vitest `--maxWorkers=1 --minWorkers=1`。
- 每个阶段：验证→独立只读复审→更新 `PROGRESS.md`→提交并快进推送 `origin/main`。

## Review Focus

- 单个不可读目录不能丢弃兄弟目录结果；若无稳定注入点则记录 `not-done`，不伪造红测（Task 1）。
- synthetic candidate 过期后必须能区分 stale 与无锚点；若 SystemClock/relay 刷新无法稳定复现，保留明确缺口（Task 2）。
- 活动目标、连接世代、观测作用域改变时不能写旧地点或重放未知动作（现有 focused regression + final audit）。
- Web 只做 TypeScript/Vite 静态验证，浏览器视觉 E2E 必须保持 `not-run`。
- 全量套件结果必须来自最终同一提交，不能混用旧日志。

---

### Task 1: Workspace directory failure boundary

**Files:**
- Modify only if a real red test is possible: `src/agent/workspace-tools.ts`
- Test: `tests/unit/workspace-tools.test.ts`
- Record: `PROGRESS.md`

**Interfaces:**
- Consumes existing `WorkspaceToolRegistry.search({query, signal?})`.
- Produces per-directory failure audit only if the filesystem failure can be injected without changing unrelated contracts.

- [ ] **Step 1: Establish a real red test** for one failing directory plus one readable sibling; assert good matches remain and audit records `readdir-failed`.
- [ ] **Step 2: Run the focused test and confirm it fails for the existing whole-walk catch behavior.**
- [ ] **Step 3: If red is genuine, add the smallest per-directory catch/continue implementation and audit record; do not add a broad filesystem abstraction.**
- [ ] **Step 4: Run workspace focused tests and Node 22 typecheck.**
- [x] **Step 5: No stable red test exists at the current public assembly; no production change made, limitation recorded in `PROGRESS.md`.**

### Task 2: Candidate stale-age evidence

**Files:**
- Modify only if a deterministic red test exists: `src/bridge/client-offline.ts`
- Test: `tests/unit/p24-round4-cli.test.ts` or a focused candidate test
- Record: `PROGRESS.md`

**Interfaces:**
- Consumes existing `CandidateObservation.status()` and HTTP `bridgeStatus.observer.candidate`.
- Produces metadata only: `source`, `freshness`, generation, scope; never pose/inventory/control eligibility.

- [ ] **Step 1: Build a deterministic clock-controlled red test for current→stale candidate evidence through an existing public assembly.**
- [ ] **Step 2: Confirm the failure is in stale metadata, not relay refresh timing.**
- [ ] **Step 3: Add only the metadata needed to distinguish stale from no anchor.**
- [ ] **Step 4: Run focused CLI tests and typecheck.**
- [x] **Step 5: Public relay assembly cannot produce a stable red test; production unchanged and `not-done` recorded in `PROGRESS.md`.**

### Task 3: Final product-chain and recovery audit

**Files:**
- Tests already in `tests/integration/quarry-task.test.ts`, `tests/integration/quarry-reopen.test.ts`, `tests/unit/remember-admission.test.ts`.
- Record: `PROGRESS.md`, `docs/superpowers/evidence/final-audit.md` if the audit snapshot is refreshed.

- [x] **Step 1: Focused quarry/reopen/remember/integration-wiring/server tests run on the final implementation commit.**
- [x] **Step 2: Verified confirmed/partial/suspended/unknown outcomes, no duplicate dig, scope isolation, goal revision fencing, and independent readonly SQLite evidence.**
- [x] **Step 3: Reconciled S01–S09 and FEC-01…61 status boundaries in `PROGRESS.md` and the existing audit; external limits preserved.**

### Task 4: Final application/Web/build regression

**Files:**
- `PROGRESS.md`

- [x] **Step 1: `npm run typecheck` passed on Node 22.23.4.**
- [x] **Step 2: `npm run build` passed on Node 22.23.4.**
- [ ] **Step 3: Run `npm run test:web` (Web TypeScript + Vite build; no browser).**
- [ ] **Step 4: Run `UV_THREADPOOL_SIZE=1 npm run test:offline -- --maxWorkers=1 --minWorkers=1` once on the final commit.**
- [ ] **Step 5: Record counts, skipped Windows tests, browser not-run, and external limits in `PROGRESS.md`.**

### Task 5: Final integration and delivery

- [ ] **Step 1: Run `git diff --check`, verify clean worktree and `origin/main == HEAD`.**
- [ ] **Step 2: Commit only verified changes, fast-forward push `origin/main`, and recheck remote SHA.**
- [ ] **Step 3: Deliver an “已接通 / 仍受限 / 获授权后的实机验收” checklist without claiming full real-game completion.**
