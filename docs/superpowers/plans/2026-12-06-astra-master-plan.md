# FurEverCraft v0.3 Astra Master Plan（文档真相收口与可测试产品交付）

> 本计划是只读审查后的执行蓝图。当前阶段只写本文件；不修改源码、其它文档、测试，不提交，不启动 Minecraft/服务器/浏览器/真实输入/外部 API。

**目标：** 把 FurEverCraft v0.3 表述为“可交给用户测试的真实可运行产品”：离线/回环入口可复现且诚实，正式入口、错误恢复、测试和用户测试脚本可继续完善；真实 Minecraft 身体、26.3 生产 observer、Windows 输入和外部模型仅在明确实测门槛后宣称。

**产品定位：** FurEverCraft 是面向长期自主 Minecraft 活动的 agent runtime：模型提出目标，原版 Java 客户端是唯一身体，技能/导航/动作账本负责执行、观察、恢复和记忆。当前 v0.3 可交付的是受限的本地 simulated/loopback/client-offline 诊断产品，不是已证明能在真实世界长期自主游玩的完成品。

**范围优先级：** P0 先做产品真相、正式入口和安全拒绝；P1 完成可离线证明的工程缺口；P2 做增强、可维护性和用户测试便利性。所有状态仅使用 `done-offline`、`done-limited`、`blocked-external`、`not-done`。

**架构原则：** 保持 TypeScript/SQLite/React/Fastify；原始字节 TCP relay + 只读 passive observer；不引入 Mod、Java Agent、内存读取、服务端组件或第二 bot。外部能力 gate（Minecraft upstream、model network、OS input、screen capture）独立且默认关闭。

**依据：** `AGENTS.md`、`README.md`、`GOAL.md`、`PROGRESS.md`、`docs/design/v0.3-implementation-handoff.md`、`docs/superpowers/evidence/final-audit.md`、当前 HEAD `5f2a9b4` 及当前工作树 diff。

---

## 0. 规划时的审查基线与工作树判断（历史快照）

执行时以[当前进度](../../../PROGRESS.md)为准。下文 D 节的 status 标量修复后来提交为 `7884816`，并未证明 Web 卡片端到端显示未知。P1 的慢写者任务先对照[已完成的本地 TCP 验收](../evidence/stage4-sse.md)，不重复建设相同探针。构建成功也不等于 SQLite native binding 加载成功；独立 open/query/close 命令见[用户手册](../../user-testing/offline.md)。

- HEAD 为 `5f2a9b4`，分支 `work/v03-takeover`，与 `origin/main` 指向同一提交；工作树有未提交修改：`PROGRESS.md`、`docs/superpowers/evidence/final-audit.md`、`src/control/service.ts`、`tests/unit/assembly-review-regressions.test.ts`，以及未跟踪的审查/计划文件。
- 当前 P0 count-honesty 改动是正确方向：unresolved stable scope 时 `ControlService.status().executions` 从伪造 `0` 改为 `undefined`，Web 用 `—` 表示未知；测试明确验证 client-offline read-only 状态。它仍是未提交改动，不能把工作树证据写成已发布能力；需在后续独立提交前跑 focused、typecheck、build、web test，并核对旧 dist 不被误用。
- `PROGRESS.md` 的最近记录已正确区分 `done-offline` / `done-limited` / `not-done`；最终审计已改为以 `5f2a9b4` 为基线并记录 count-honesty 修复，但全文仍需与 README、handoff、用户手册统一产品定位和限制。
- `src/agent/workspace-tools.ts` 仍是同步、只读 prototype：`readdirSync` 异常会被折叠为 `scan-failed`，`realpath`/`stat`/`read` 之间有 TOCTOU，未接入生产 ToolRegistry；不能把 prototype 的单元测试称为生产工作区安全完成。
- 代码/测试已存在大量安全边界，但需逐项确认“accepted receipt ≠ world effect”：`chat`、`lookAt`、`explore`、`place`、`dig`、`gather` 的 accepted、observed、confirmed 语义不能混用；默认 simulated/fake 与 gather 的同源夹具不能自证真实能力。
- 关键未覆盖项已确认：workspace `readdir` failure、TOCTOU/openat/FD 校验、better-sqlite3 ABI 复核流程、client-offline fail-closed、26.3 codec/observer、跨进程 model continuation/CAS、active goal restart、SSE slow-writer、unresolved scope UI 显示 0（当前改动正在修正）。

---

## A. 当前真正可运行、用户可测试的入口

以下命令均应在 Node 22、仓库根目录执行。预期结果是“命令/输出达到所写边界”，不是“真实 Minecraft 完成”。正式入口优先复用 `npm run build` 后的 `dist/cli/main.js`。

| 入口 | 命令 | 用户可观察结果 | 诚实边界 |
|---|---|---|---|
| 依赖与编译 | `npm ci && npm run typecheck && npm run build` | 退出码 0；SQLite ABI 须另做实际 open/query/close | 仅本机构建，不等于生产环境/CI/Windows |
| 回环玩家 | `npm run serve -- --loopback-player --no-pairing`；另一终端 `npm run cli -- attach --url http://127.0.0.1:3000`，输入 `message walk 0 3`、`executions` | simulated 3D 夹具移动、执行记录可读 | fake helper、固定地形、脚本模型；不证明真实物理/输入/模型理解 |
| 回环采集 | 同上输入 `message gather stone` | 夹具石块、模拟库存和 effect/ execution 可观察 | 不证明真实库存拾取、工具耐久、可达性或长期规划 |
| 回环断连恢复 | 启动时加 `--fixture-disconnect-on-walk 2`，先输入 `goal set walk-test walk 0 3`，断开后输入 `recover` | 旧执行不冒充成功，新连接重新观察并规划 | 不证明崩溃接管、跨进程 model continuation 或真实重连 |
| 通用 simulated | `npm run serve -- --profile simulated --config configs/serve-offline.example.json`；`attach` | 匿名只读/聊天/停止；未解析 scope 拒绝新目标 | `goal-scope-unresolved` 是正确 fail-closed，不是缺陷性“无数据” |
| client-offline 诊断 | `npm run serve -- --profile client-offline --config configs/client-offline.example.json`；`npm run cli -- doctor --profile client-offline`；`attach` | 127.0.0.1 配对控制台；示例配置 candidate disabled，控制面只读，`arm` 被拒绝 | 没有经核实 Java 身体、26.3 生产 codec、输入校准；不得用 candidate 当生产身体 |
| bridge fixture | `npm run bridge:protocol`、`npm run bridge:fixture`；`npm run cli -- bridge --mode inspect --config ...` | 本地 TCP 字节回环/配置检查 | fixture/synthetic only；不是 live relay |
| 26.3 PLAY 回放 | `npm run cli -- bridge --mode play-replay --input configs/java-26.3-play-replay.fixture.json` | 输出 `synthetic`、解码计数、候选锚点 | 已拆帧候选样本；未知碰撞保持 unknown；不证明生产 26.3 codec |
| 离线测试 | `npm run test:offline -- --maxWorkers=1 --minWorkers=1` | 当前基线记录为 96 文件、882 passed、14 skipped、896 total（以实际重跑为准） | 跳过 Windows/外部项；测试数不等于产品能力 |
| 集成/耐久/诊断 | `npm run test:v:offline` | integration、soak、diagnostics 离线通过或逐项记录 | 不能替代浏览器/真实客户端/外部 provider |
| Web 静态 | `npm run test:web` | Web TypeScript + Vite build 退出 0 | 浏览器 E2E 本轮 `not-run` |
| Web E2E | `npm run test:web:e2e` | 只有在获准安装/启动浏览器的后续环境运行 | 本轮禁止运行、禁止伪造通过 |
| 知识校验/发布 | [固定 30 文件的校验命令](../../knowledge/README.md)；若发布，另需 `--publish --db <已有专用测试库>` 及所有权 | 固定样本哈希/覆盖校验，发布需数据库所有权 | 30 文件/3344 facts 是 partial subset，不是完整 26.3 |
| trace | `npm run trace:export -- --db <专用测试库> --out <新文件>` / `npm run trace:replay -- --file <同一文件>` | 只读、有界导出/回放 | 操作者全库导出（需现存文件库，回放需 --file）；有界和只读均不代表账号隔离或可公开分享 |

用户测试手册必须把上述入口分成“推荐体验（loopback-player）”“只读诊断（client-offline）”“研究/回放（bridge/play-replay）”，并为每一步列预期状态、失败时安全表现、清理命令和禁止推论。

---

## B. 离线工程任务（P0/P1/P2）

### P0：产品真相、正式入口和 fail-closed

#### P0-1 Documentation truth pass（最高优先级）

**文件：** `README.md`、`GOAL.md`、`PROGRESS.md`、`docs/design/v0.3-implementation-handoff.md`、`docs/superpowers/evidence/final-audit.md`、新增 `docs/user-testing/v0.3-user-test.md`（或等价路径）。

**正式入口：** README 命令矩阵、`serve`/`attach`/`doctor`/`bridge`/`knowledge:import`/trace 命令；文档不得另造旁路命令。

**红测：** 文档审查脚本或人工 checklist 对以下词/句失败：把 fake/simulated 写成真实；把 candidate 写成 production；把 accepted 写成 effected/confirmed；把 test count 写成能力；把 `executions: 0` 当 unresolved scope；把 browser/Windows/26.3/live/provider 未运行写成通过；把“长期自主游玩已完成”写成当前状态。检查所有命令在 README 与用户手册一致、路径存在、状态词合法。

**绿测：** `npm run typecheck`、`npm run build`、`npm run test:web`、现有 focused tests；人工逐页核对 README/GOAL/PROGRESS/handoff/final-audit/user-test 的能力分层、限制、证据链接和 HEAD/工作树状态。

**验收证据：** 文档 truth matrix：每一能力列 `状态/入口/证据/边界/禁止宣称`；所有“当前可用”都能指向正式命令与测试/观察结果；所有外部项写 `blocked-external` 或 `not-done` 并写缺件。

**禁止过度宣称：** 不写“完整 v0.3”“真实 Minecraft 已完成”“模型能理解任意自然语言”“loopback 等同真实客户端”“26.3 已兼容”“通过测试数量证明自主能力”。

#### P0-2 Count-honesty / unresolved scope 正式接线

**文件：** `src/control/service.ts`、`tests/unit/assembly-review-regressions.test.ts`、`web/src/presentation.ts`、`web/src/App.tsx`（仅在测试暴露缺口时改）。

**正式入口：** `client-offline` `status`、HTTP `/api/v1/status`、Web metric。

**红测：** 未解析 stable scope 时 HTTP/CLI/Web 不得输出 `executions: 0`，不得显示“无执行”；应返回 undefined/unknown（Web `—`），`goal.set` 返回 `goal-scope-unresolved` 且不写 goal。

**绿测：** focused assembly-review + web-presentation；typecheck/build/web test；用正式 client-offline runtime 而非直接 store API。

**验收证据：** response JSON、Web presentation assertion、SQLite 无 placeholder scope/goal；提交前清楚区分当前工作树与提交后证据。

**禁止过度宣称：** 该修复只证明计数诚实与拒绝写入，不证明真实身体接线。

#### P0-3 better-sqlite3 ABI 与可运行性复核

**文件：** `package-lock.json`（仅依赖变更时）、`docs/user-testing/v0.3-user-test.md`、`docs/superpowers/evidence/` 新增 ABI 复核记录；不默认改源码。

**正式入口：** `npm ci`、`npm run typecheck`、`npm run build`、最小 SQLite open/close smoke。

**红测：** 在不同 Node ABI 或未重建 native module 环境运行 smoke，必须失败为明确 ABI/加载错误，不能把旧 `dist` 测试当绿。

**绿测：** 当前 Node 22.23.4/22.x 在干净依赖后 `npm ci`、typecheck、build、关键 SQLite integration 均退出 0；记录 `process.versions.modules`、better-sqlite3 可加载和命令输出。

**验收证据：** 可复现日志和环境前提；失败时标 `not-done`/环境阻塞，不改断言绕过。

**禁止过度宣称：** 本地 ABI 绿不等于所有 Node/OS/CI 绿。

#### P0-4 client-offline fail-closed 与正式入口审查

**文件：** `src/execution/factory.ts`、`src/control/service.ts`、`src/bridge/*`、`tests/unit/assembly-review-regressions.test.ts`、`tests/integration/cli-attach.test.ts`、`README.md`。

**正式入口：** `serve --profile client-offline`、`doctor --profile client-offline`、`attach arm/status`。

**红测：** synthetic/candidate body、unknown dimension、observer gap/stale、未校准 helper、上游关闭时均拒绝 arm/写动作；不得把 CandidateObservation 投影进可信 WorldState/ModelContext。

**绿测：** 正式 CLI/HTTP/doctor 一致报告 `read-only`/`degraded`/`controlEligible=false`；候选元数据可诊断但不发布 pose/chat/inventory/cells；旧 session/epoch 不可写。

**验收证据：** CLI JSON、HTTP body、doctor report、scope/goal/effect DB 查询和 focused tests。

**禁止过度宣称：** `client-offline` 目前是只读诊断入口，不是“离线真实玩家”。

---

### P1：可离线证明的代码缺口与纵向链

#### P1-1 Workspace 工具隔离与 ToolRegistry 正式接线

**文件：** `src/agent/workspace-tools.ts`、生产 ToolRegistry/router/executor 接线文件、`tests/unit/workspace-tools.test.ts`、新增 integration test。

**正式入口：** 模型工具注册表中的 workspace read/search（默认 network/shell/write off）。

**红测：** 真实临时目录注入 `readdir` EACCES/异常；目录遍历失败返回稳定 `readdir-failed` 并审计，不改成成功空目录。TOCTOU fixture 在 `stat` 后替换 symlink/file，必须拒绝或使用 FD/openat 校验；超预算、取消、root escape、broken entry 都失败闭合。

**绿测：** 使用 `open`/FD 或等价原子安全策略，单文件 read/search 不跨 root；生产 Router→Executor→ToolRegistry 调用而非直接 fixture API；总 files/bytes/depth/deadline/cancel/audit 均有界。

**验收证据：** 独立临时文件/目录与跨层调用 trace；测试不得只调用 registry prototype。

**禁止过度宣称：** 未完成生产接线前只能写 `done-limited` prototype。

#### P1-2 ActionGateway/EffectCoordinator 纵向合同补洞

**文件：** `src/execution/action-gateway.ts`、`src/execution/effect-coordinator.ts`、`src/agent/router.ts`、`src/skills/skills.ts`、相关 migrations/tests。

**正式入口：** HTTP/CLI `message`、scheduler goal wake、skills `chat/look_at/explore/gather`。

**红测：** DB barrier fail => zero dispatch；prepared/may-have-dispatched/ambiguous 不得变 confirmed；accepted receipt 不得当 world effect；取消/停止/目标修订/身体世代失效时晚到结果不可写；gather 每次 dig 独立 effect。

**绿测：** 同一正式 HTTP message 从 Router→Executor→Gateway→Skill→Motor/InputSink→effect ledger，覆盖 success/failure/cancel/restart；独立 world/effect evidence 与 fixture provenance。

**验收证据：** `quarry-task`/`quarry-reopen`/place-atomic 等 integration logs、SQLite effect rows、scope/revision/epoch assertions。

**禁止过度宣称：** simulated body 的 effect 只证明账本/边界合同，不证明真实世界改变。

#### P1-3 Active goal restart 与跨进程 model continuation/CAS

**文件：** `src/autonomous/tasks.ts`、`src/providers/session.ts`、`src/execution/factory.ts`、SQLite migrations/store、`tests/integration/model-reopen.test.ts`、新增 subprocess/CAS tests。

**正式入口：** `goal set`、Runtime close/reopen、同一 SQLite 的第二进程/owner 接管、`recover`。

**红测：** 运行中进程退出/重启后 active goal 不重复派发已确认 action；model turn pending 跨进程恢复为 unknown/incomplete 或可证明 continuation；同一 effect/goal revision 的跨进程 CAS 冲突必须失败，旧 owner/epoch 不可覆盖；非 clean fence 拒绝接管。

**绿测：** 两个独立 Node 子进程共享 file-backed DB；第一进程在 provider/tool/effect 边界停止，第二进程按 durable ledger 恢复；独立 provider call counter、request hash、effect revisions、owner fences 证明没有同源自证。

**验收证据：** subprocess logs、DB before/after、CAS conflict response、未重派动作计数。

**禁止过度宣称：** 当前同进程 receipt replay、paused goal 重放或 fixture wake 不等于跨进程 continuation/active autonomous restart。

#### P1-4 SSE slow-writer/resync 独立字节级证据

**文件：** `src/control/*` SSE/EventHub/HTTP、`tests/integration/sse-slow-reader.test.ts`、`tests/integration/sse-restart.test.ts`。

**正式入口：** Fastify SSE endpoint、CLI/Web reconnect。

**红测：** deterministic slow writable socket/backpressure、ring gap、old cursor、scope mismatch、client abort；服务级/连接级额度超限必须断开或 gap，不能无限缓存。

**绿测：** 真实 HTTP socket bytes 观察到 snapshot/replay/cursor 单调、resync、socket close；持久事件可 replay，volatile 事件不伪造 durable。

**验收证据：** socket transcript、cursor、水位、scope、byte budget、关闭原因。

**禁止过度宣称：** file-backed EventHub projection tests 不能替代 slow-writer HTTP 证据。

#### P1-5 26.3 codec/observer/projector 证据收口（不在无资料时伪造）

**文件：** `src/compat/*`、observer/projector、固定 manifest/config、`tests/unit/candidate-play-session.test.ts`、`tests/integration/play-body-projection.test.ts`、`docs/research/*`。

**正式入口：** `bridge --mode play-replay`、client-offline candidate observer。

**红测：** 未安装/未核实 native 26.3 schema 时 decode capability 为 `absent/unsupported`；压缩/framing/丢帧/unknown collision/registry mismatch 不发布可信 pose；同源 roundtrip 不算互通。

**绿测：** 仅在有独立固定原始字节和 registry/codec 来源时，逐包解码、session/epoch、gap、WorldState projector、model/CLI read-only 观察链通过；否则保留 `not-done`。

**验收证据：** 原始字节 SHA、来源锁、独立 expected fields、projector provenance。

**禁止过度宣称：** 26.3 candidate、PLAY replay、mcmeta subset、Rosegold geometry 不等于完整生产兼容或真实物理。

#### P1-6 accepted-vs-effect 语义审查

**文件：** `src/skills/skills.ts`、`src/skills/navigation.ts`、`src/agent/router.ts`、`tests/unit/execution-skills.test.ts`、`tests/integration/quarry-task.test.ts`。

**正式入口：** `message chat/lookAt/explore/gather/place/dig`、scheduler。

**红测：** `chat` accepted 仅为发送/注入回执；`lookAt` accepted 仅为朝向请求；`explore` accepted 仅为观察/路径阶段；dig/gather accepted 但无观察/库存增量必须 ambiguous/partial/failed；无 effect row 或 effect 非 confirmed 不得返回成功。

**绿测：** 每类动作都有独立 evidence schema、terminal outcome、取消和超时；gather 使用独立 inventory/world evidence；测试夹具输出必须标 synthetic/simulated。

**验收证据：** execution/effect rows、receipt fields、inventory delta、world snapshot 和 source provenance。

**禁止过度宣称：** “accepted”“dispatched”“observed”不得写成“effect confirmed”。

#### P1-7 动态 scope/time 与 unresolved UI 贯通

**文件：** `src/contracts/*`、`src/state/*`、`src/autonomous/memory.ts`、`src/control/service.ts`、Web presentation/tests。

**正式入口：** status/goals/executions/effects/memories/places/SSE。

**红测：** account/world/dimension 缺失、切换或 epoch 变化时，读写拒绝或显示 unknown；不能沿用旧 scope、不能把 unresolved count 显示 0；`performance.now` 不可当 Unix timestamp。

**绿测：** 统一 `ExecutionContext`/clock/evidence 在正式 HTTP、scheduler、memory、SSE 共享；跨 scope 数据不可见；Web/CLI 同语义。

**验收证据：** DB scoped rows、HTTP JSON、Web presentation unit、time basis assertions。

**禁止过度宣称：** unresolved unknown 是安全状态，不是“没有数据”的事实。

#### P1-8 better-sqlite3/DB migrations 5–7 与 readonly ownership

**文件：** `src/persistence/*`、migration files、`tests/unit/persistence.test.ts`、`tests/integration/model-reopen.test.ts`、`tests/diagnostics/*`。

**正式入口：** runtime factory、`doctor/status --db`、trace readonly。

**红测：** 非 clean owner/closing/uncertain lock 拒绝接管；readonly 查询不迁移/不写；migration 失败不替换 active release；跨进程 CAS 冲突可见。

**绿测：** file-backed DB 两次启动、schema/mtime、migration 5–7、ownership fence、readonly trace 和 ABI smoke 通过。

**验收证据：** migration version、lock rows、mtime/schema、readonly open logs。

**禁止过度宣称：** SQLite 本地重开不等于真实多主机/云部署一致性。

---

### P2：增强与可维护性（不阻挡基础用户测试）

1. `docs/knowledge/README.md` 与 importer：把 30-file/3344-fact subset 的 provenance、coverage、缺失引用三态做成用户可见报告；完整 26.3 仍不宣称。
2. 静态依赖边界检查：禁止业务层直接导入具体 protocol/version/driver/store writer；验证真实 TS import graph，不用字符串搜索自证。
3. Windows helper artifact/manifest/hash 与 CI 脚本：准备 PowerShell 5.1 dry-run，但 Linux 仅 `not-run`；`FEC-15/17/18/60/61` 保持外部限制直到 Windows 证据。
4. 用户测试脚本增强：清理、日志打包、秘密脱敏、失败恢复、诊断 JSON、expected/actual 表，默认不要求真实世界。
5. Web 文案与状态组件：统一 `unknown/degraded/synthetic/simulated/blocked-external`，隐藏或禁用会误导用户的 arm/production actions；浏览器 E2E 与 360/768/1024 视觉记录保留 `not-run`。
6. bounded soak/chaos：helper timeout、observer gap、provider cancellation、slow writer、restart/late response；每个结果写 fixture provenance，不以数量升级状态。

---

## C. 只能用户实测完成的任务

以下不得用 fixture 或离线测试替代，必须在用户授权、具备配置和安全回滚后执行：

1. **真实 Java 26.3 身体链：** Java 客户端/版本、已授权 Minecraft 上游地址和端口、目标服务器/账号、被动 observer 原始字节样本、完整 protocol/registry/codec/碰撞基线；验收首个可信锚点、连续 session/epoch、gap/stale、unknown collision，不发布未证实字段。
2. **真实 OS 输入/Windows helper：** Windows 10/11、PowerShell 5.1/.NET、固定 helper hash、目标窗口 PID/HWND、dry-run 先行；验收 heartbeat 自主放键、held replacement、窗口切换、超时/迟到/重绑/崩溃释放。生产 `allowOsInput` 仍默认关闭，禁止直接 SendInput 作为首次试验。
3. **真实 provider：** 用户自己的 API key、provider/model、`allowModelNetwork=true`、超时/预算/取消/重试配置；验收请求脱敏、同 requestId 冲突、provider failure、模型工具调用不越过 action/effect gate。不得在本批调用付费 API。
4. **浏览器/Web 视觉：** 安装并启动 Playwright 浏览器，运行 `npm run test:web:e2e`，记录 360/768/1024 视觉验收、SSE reconnect、arm/read-only、错误恢复；未跑即 `not-run`。
5. **长期自主活动：** 在用户指定测试世界和观察窗口中，验证目标持久化、断线/重连/崩溃恢复、聊天/探索/采集/记忆、未知效果不重放，提供录屏/日志/世界前后状态；这是产品目标验收，不可由 loopback 结论替代。

**用户实测准备包：** `configs/client-offline.example.json` 的目标映射、pairing code 文件（不进 argv/日志）、provider key 文件、Windows helper artifact/hash、测试世界坐标/恢复点、日志脱敏规则、停止/撤权/清理步骤、逐项 expected/actual 表和失败时保留的 SQLite/trace。实测前必须确认所有 gate 独立、可撤销，且不使用第二 bot/Mod/内存读取。

---

## D. 当前 P0 count-honesty 未提交改动审查意见

结论：**方向正确、应保留，但当前只能视为未提交的工作树修复。**

- `src/control/service.ts` 的 `read ? count : undefined` 正确消除 unresolved stable scope 的伪零；不应改成空数组或字符串，因为 API 类型/前端 presentation 需要区分 unknown。
- `tests/unit/assembly-review-regressions.test.ts` 使用正式 `createRuntime({ profile: 'client-offline' })`，验证 `read-only` 与 `executions: undefined`，不是直接 store 自证；应再断言 HTTP `/api/v1/status` 和 Web `displayCount`，并保证无 goal placeholder/无稳定 scope。
- `PROGRESS.md` 和 `final-audit.md` 的措辞已披露修复，但需在提交前重跑 focused assembly/web、typecheck、build、test:web，并核对 dist 是当前源码构建产物；旧结果不得覆盖新结果。
- 该改动不扩大能力：它只修正计数诚实和 unresolved goal 写入边界，不让 client-offline 变成可控制身体，不证明 observer/26.3/真实世界。
- 合并门槛：工作树 diff 只含本修复和对应证据；审查者确认 `undefined` 在所有 API/CLI/Web 层保留为 unknown；之后单独提交，引用确切命令与输出。

---

## E. 计划执行顺序、review gate 与最终交付清单

### 阶段 0：只读冻结与文档真相表（P0-1/P0-2/P0-3）

1. 冻结 HEAD、工作树、Node/npm/ABI、`dist` 时间戳；不把未提交 diff 当基线。
2. 生成能力矩阵：真实目标、当前入口、证据、状态、限制、禁止措辞、下一门槛。
3. 完成 README/GOAL/PROGRESS/handoff/final-audit/user-test 统一；保留历史证据，不批量重写历史。
4. Review gate：逐命令可复制；所有外部项 `blocked-external`/`not-done`；无“测试数量=能力”；count-honesty focused 证据存在。

### 阶段 1：正式入口与 fail-closed（P0-2/P0-4）

1. 先红测 unresolved count、unknown scope、candidate arm、stale/gap 拒绝。
2. 最小修复并跑 focused → typecheck → build → test:web。
3. Review gate：CLI/HTTP/Web/doctor 同语义；无新 fake production path；日志秘密脱敏。

### 阶段 2：生产工具与动作效果（P1-1/P1-2/P1-6/P1-7）

1. workspace readdir/TOCTOU 红测，FD/openat 或等价策略；生产 ToolRegistry 接线。
2. ActionGateway/EffectCoordinator 逐动作 success/failure/cancel/restart；accepted/observed/confirmed 分层。
3. scope/time 与 Web/CLI 贯通。
4. Review gate：跨层正式入口 trace；独立 evidence；不能由 fixture 回显自证。

### 阶段 3：持久化、重启、SSE（P1-3/P1-4/P1-8）

1. migrations/ownership/readonly/ABI smoke。
2. 两独立子进程 active goal/model continuation/CAS；不完整轮次保守恢复。
3. deterministic slow-writer/resync 字节证据。
4. Review gate：旧 owner/epoch 不复活；已确认动作不重派；慢写者不无限占资源；socket transcript 与 DB 证据齐全。

### 阶段 4：26.3 候选与 Windows 交接准备（P1-5/P2-3）

1. 离线只能完成独立 codec/registry/fixture provenance；没有独立资料就保留 not-done。
2. 准备 Windows dry-run 包、hash、命令和实测表，不在 Linux 伪造通过。
3. Review gate：candidate/partial subset/geometry 不能晋升 production；外部实测配置完整。

### 阶段 5：最终验证与用户交付（P2 及收口）

1. Node 22 typecheck/build、`test:offline`、`test:v:offline`、`test:web`、demo、doctor、bridge、trace 全部按资源预算运行；逐项记录失败/跳过/not-run。
2. 浏览器、Windows、Minecraft、provider 未运行项保留明确状态。
3. Review gate：最终 diff、证据 hash、工作树、命令输出、文档链接一致；不提交/发布/部署除非用户另行授权。

**最终交付清单：**

- [ ] README/GOAL/PROGRESS/handoff/final-audit/user-test 统一产品定位、能力层级、限制、命令和禁止措辞。
- [ ] 当前可运行入口矩阵和失败恢复脚本；loopback 推荐体验可复制。
- [ ] count-honesty 修复及正式 client-offline fail-closed 证据。
- [ ] workspace readdir/TOCTOU/ToolRegistry 生产接线证据（否则明确 `not-done`）。
- [ ] ActionGateway/EffectCoordinator accepted-vs-effect 纵向证据。
- [ ] active goal restart、跨进程 continuation/CAS、SSE slow-writer 独立证据（否则明确 `not-done`）。
- [ ] 26.3/Windows/provider/browser/真实世界实测准备包与 `blocked-external` 列表。
- [ ] 全部命令、测试输出、ABI、fixture provenance、scope/epoch/recovery 记录。
- [ ] 最终 no-claim 清单：不把 simulated/fake/gather 同源夹具、测试数量、候选回放、partial knowledge、accepted receipt 当生产能力。

---

## F. 两轮反向审查与计划修正

### 第 1 轮：正式入口、scope/unknown、accepted-vs-effect、取消/重启/并发

**发现：** 初始分阶段草案若只列 S01–S09，会漏掉用户真正会执行的 `serve --loopback-player`、`attach`、`doctor --profile client-offline`、`bridge --mode play-replay`、`knowledge:import`、trace 和 Web static entry；会把 unresolved scope 的 0 当无数据；会把 chat/lookAt/explore/gather 的 accepted/dispatch 当世界效果；会漏掉 cancel、pause、stop、quit、recover、目标 revision、session/body epoch、并发 requestId 和 owner interlock。

**修正：** 本计划新增 A 命令矩阵和 P0-4；把 count-honesty 设为 P0；P1-2/P1-6/P1-7/P1-8 每项都要求 success/failure/cancel/restart/concurrency；所有状态输出必须以 unknown/degraded/read-only/synthetic 标注，且列出正式入口及证据。

### 第 2 轮：fixture 自证、离线可证明、只能用户实测

**发现：** 只看通过数量或 fixture roundtrip 会错误证明真实能力：默认 simulated/fake、gather 同源 world/inventory、candidate PLAY replay、mcmeta subset、Rosegold geometry、in-process ledger、file-backed SSE projection 都可能自证；另有 workspace readdir failure、TOCTOU、better-sqlite3 ABI、26.3 codec、Windows helper、browser、external provider 和长期自主活动只能在不同门槛下验证。

**修正：** 每个任务新增“验收证据/禁止过度宣称”；P1-3 要求两独立子进程、provider counter、CAS conflict 和 DB evidence；P1-4 要求真实 HTTP socket bytes；P1-5 要求独立原始字节/来源锁；C 部分单列用户实测缺件、配置和验收步骤；README 与 user-test 强制显示 `synthetic/simulated/candidate/unknown/blocked-external/not-run`。计划不再使用测试数量推断产品能力。

---

## 结论

当前最可靠的交付不是宣称“真实 Minecraft 已完成”，而是交付一个可复制的本地产品测试包：用户能启动 loopback agent、发目标、观察执行/effect、制造断连并恢复；也能运行 client-offline 只读诊断并看到明确的未知/降级状态。文档真相 pass 必须先完成，随后按 P0→P1→P2 垂直链推进。凡依赖真实 Java 26.3、Windows、浏览器、外部模型或长期世界行为的项，在具备实测前提前保持 `blocked-external`/`not-done`，不以 fixture、模拟结果或测试数量替代证据。
