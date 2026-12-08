# Independent Agent Harness Implementation Plan

> **For agentic workers:** Use `executing-plans` or `subagent-driven-development` task-by-task. 本计划提供已授权的执行顺序，不是交付状态；交给实现者后直接执行，无需再选供应商或工作区方案。

**Goal:** 从正式 CLI/HTTP 启动不依赖 Minecraft 的 Agent，在用户独立授权的托管卷内编辑项目、在真正隔离环境执行命令，能取消、重开并如实报告不确定效果。

**Architecture:** 中性 Core 拥有会话、目标、调用身份和操作收据；可信 host 持有 provider 凭据、卷与作业句柄；不可信程序在受限 backend/VM。MC 后续作为可选插件，不改其效果权威。

**Tech stack:** Node 22、TypeScript、SQLite、Fastify、OpenAI-compatible Chat Completions、独立文件/命令 broker、Vitest 单 worker；Windows 分发 portable Node，无 npm。

**Spec:** [已批准设计](../specs/2026-12-08-independent-agent-harness-design.md)。本计划中的入口、路径与测试是需创建的交付，不代表已有实现。

## Global Constraints

- 托管卷 + 仅 operator 本地显式 import/export。不自动挂载宿主目录或双向同步；外部路径不进入模型 schema。命令 `cwd` 只定位卷内目录，不是安全边界。
- 兼容 API 指模型协议 `/v1/chat/completions`，与控制面 `/api/agent/v1` 分离。配置允许的 endpoint/model 和独立网络、内容披露 grant；gate 默认关闭，密钥从受控文件/环境进入宿主 transport。开发验收仅用注入 transport 或无费用 127.0.0.1 兼容夹具，不调用外部或付费 API。
- Windows 默认普通用户、自动只读检测、不要求管理员、不弹 UAC、不自动安装系统功能/启用 Hyper-V。已有隔离后端须通过运行工作证明；无合格后端明确不能执行，不以 PowerShell/cmd/WSL/cwd 替代。
- 增量交付；不覆盖 RC4、不换 MC 默认路径、不借旧全绿证明新系统完整。单 worker、文件 SQLite、小临时卷、bounded time。无合格 runner 时开发其余可离线内容，不跳过隔离测试却称完整。

## Review Focus

1. A/C：兼容 endpoint 配置不等于网络及文件披露授权；旧历史、重试和 redirect 不能穿过撤权。
2. B/D：路径、链接、替换竞态、卷代和 quota；真实同卷文件与命令，宿主秘密/网络/控制面不可达。
3. C/D：pause/revise 返回成功后的未提交旧操作不能发布；老目标、迟到回包不得复活。
4. C/D：退出码≠卷提交结果；publish 后、receipt 前 crash 不得重执行或将目标快照视为因果证明。
5. E/F：MC 行为隔离、Windows 无隔离后端时零项目进程、干净 Windows 实机免 npm 与操作树清理。

## 对齐当前 DeepSeek Harness 的范围（功能语义，不做兼容克隆）

只读参照 Web profile 的已安装 `@deepseek-ai/dsh` **0.2.2-rc.5**，可核对 [CLI manifest](</home/orca/dsh-app/node_modules/@deepseek-ai/dsh/package.json#L2-L4>)、[工具注册与呈现文档](</home/orca/dsh-app/node_modules/@deepseek-ai/dsh/docs/user/develop/basic/tool.md#L18-L32>)、[shell 能力与 job 实现](</home/orca/dsh-app/node_modules/@deepseek-ai/dsh-tool-bash/src/index.ts#L1-L37>)。这些链接为本地安装定位，不是运行依赖。

| 参照能力 | FurEverCraft 可观测验收 | 不承诺 |
|---|---|---|
| 会话→模型→注册工具→结果→下一步 | A4 同一正式会话发两轮兼容请求，第二轮含正确配对结果；C 根据测试失败改文件 | 不复刻提示词、模型行为或 DSH provider SPI |
| 工作区与执行权限分开 | B 证明 host 数据、网络和句柄不可达；C 独立验证卷字节 | 不继承本次 DSH 用户目录、沙箱配置、提权许可 |
| CLI 与工具扩展点 | standalone 与 attach 可独立部署；同 descriptor 供模型与 dispatcher；MC 缺席仍工作 | 不复刻 GUI/插件市场，不宣称 DSH 插件或 API 二进制兼容 |
| 作业归属、取消与会话恢复 | 按 operationId 取消、确认树退出；迟到结果受 revision/generation fence，重开只读 witness | 不声称状态未知的动作已撤销，不复制第三方 provider 的 opaque 会话 |
| 工具进度与终态可观测 | 真实 CLI/HTTP/SSE 可读有界脱敏状态、退出码、卷效果与失败原因 | 不输出完整源码/密钥/模型内部推理，不要求 DSH UI/render API |

计划任务、子代理、长期自动目标可作为后续独立授权包；当下不修改 DSH 安装、profile 或插件。

## 两条产品线与汇合合同

**通用 Agent 线**自 A 起独立开发、发布、暂停、恢复；A–D/F 不等 MC 26.3。**Java 26.3 适配器线**立即独立开发/运行自己的正式能力入口、probe 与生命周期（session/observer epoch、gate、stop/release），由 MC owner 持有，既不改 standalone CLI，也不等待 Core 完成。E 仅指双方稳定后的 *集成*，不是 MC 线开始日期。方向：MC adapter → 中性 capability/descriptor、authority 与 outcome 端口，Core 不反向依赖 Java/registry/MC SQLite。独立发布时各报自己的版本/缺件。汇合 gate 用真实 adapter 能力入口和 Core composition 做契约矩阵：未安装/版本不匹配→Core 可用且无游戏写；candidate/stale/foreign scope→拒派；合成可验证效果须带来源且同 request 只派一次；Core pause/revise 及 MC 世代变化均 fence 旧操作，MC 释放失败记 uncertain；MC 的 accepted 不转成 Core confirmed。真实 26.3 未具备时只证明接口和拒绝边界，不阻挡 standalone 发版，不把此测试替代 MC 实机证据。

## 执行协议与职责

角色交接：Astra 仅负责本次首次规划，交回计划后结束，不参与后续评审或开发。后续技术决策、架构复审由 Sol 负责；合同、验收和边界已明确的开发任务可交由 LaneAI `deepseek-v4.1-flash`。遇到未定的权限、隔离、恢复或跨线接口语义，由 Sol 决策后再实施，不回派 Astra。

优先使用 Flash 承接合同、文件边界和验收已定的实现包，不按包的行数或规模限制委派。核心框架、可信协议、复杂函数可由一位 Sol 主写；必须由另一位未主写该范围的 Sol 独立复审，同一人不得自证通过。

每阶段由一位集成 owner 管理公共接口、schema 迁移与提交。Core、storage/backend、provider、CLI/HTTP、platform 可并行写各自文件；同一个 composition/现有 ProviderSession 修改只由其 owner 集成。不用工作量数字替代验收：先在旧行为观察有效红灯，最小实现，绿测，记录真实入口/失败/取消/重启及未覆盖边界，阶段结束更新唯一进度。保留独立证人：宿主外部哨兵、只读 DB、第二进程、真实服务收到的 payload 与实际卷字节；不得拿同一对象返回值自证。全流程不需要等待新的技术选型。

无人值守执行：lead 指定每条线和包的 owner；Sol 是共享计划、研究结论、证据、`PROGRESS.md` 和整合的单写者，Flash 只写已分配的实现/测试范围。共享接口、边界或验收有变，Sol 立即通知受影响 owner，必要时明确停哪一块、其余无依赖工作继续。Flash 发现会改变公开合同、跨线依赖或权限边界的偏差时立即同步 Sol，不等到阶段结束；常规工程决策由当前 owner 自主闭环，不把每步变成审批；恢复上下文后先向相关 owner 确认当前基线与占用文件。

交接与发布：实施 owner 提供基线、精确文件范围、RED/GREEN 命令与结果、真实可观察证人、未覆盖项和冲突；Sol 复用已核对的同源码结果，不无故重跑，获交接后才集中更新共享进度/证据。每包只暂存已复审的明确路径，核对 staged diff、秘密/日志/ZIP 和并行变更；依既有授权仅向 `origin/main` 快进，不 force、不改权限。发现非快进或未预期的并行改变即停止该次推送，不覆盖；成功后只读核对远端完整 SHA，报告本地提交、远端 SHA 和验证边界。发布产物与远端权限变更仍不在此流程内。

## A · 独立核心首包（立即实施，无沙箱也能交付的真实能力）

**职责与落点：** Core owner 建 `src/harness/ports.ts`、`src/harness/core/{runtime,tool-registry}.ts`、`src/harness/storage/operations.ts`、`src/harness/composition.ts`；entry owner 建 `src/cli/agent.ts`、`src/server/agent.ts`，在 `package.json` 添加独立 `agent` 启动项。不得静态导入旧 MC CLI、Factory 或默认技能。provider owner 从 `src/providers/session.ts`/`tools.ts` 分离中性分类与类型，游戏 classifier 仅从游戏 composition 注入；复用已存在 canonical session/重试合同。

- [ ] A1 先写 `tests/integration/harness-core-cli.test.ts`。构建后的独立入口 `node dist/cli/agent.js workspace create --state-dir <private-dir>` 生成 opaque ID 和初始持久空卷；`node dist/cli/agent.js serve --profile standalone --workspace <id> --state-dir <private-dir> --host 127.0.0.1 --port 0 --pair-code-file <file>`；第二进程 `agent attach --url <announced-url> --pair-code-file <file>`。配对交换由 `POST /api/agent/v1/pair` 单次限时验证；凭证不进 URL/日志/子进程。GET `capabilities`、`sessions`、`operations/:id`、`events`（SSE）及 POST `commands` 均在 `/api/agent/v1/` 下，仅对合法连接放行；浏览器 cookie 需 origin/CSRF，CLI 使用绑定凭证。拒绝未配对、错误 scope，不泄露存在性。`quit` 仅 detach，`shutdown` 归 owner。
- [ ] A2 固定 command envelope `{requestId,command,payload,expectedRevision?}`。`session.open` 绑定 operator/workspace；`goal.set` 新建、`goal.revise` 比 revision、`pause/resume/cancel/shutdown` 持久 fence；`message` 驱动一次模型决策；同 scope+ID 同 hash 重放原收据、异 hash 409。独立 DB 表至少保存 session、goal+revision、operationId/requestHash、owner/boot、generation、terminal/unknown；不存 secret/raw prompt。A 阶段无可执行 backend 时返回 `exec.available=false` 带稳定原因，不生成进程、不发布文件效果。第二次真实进程重开同库检查 goal/revision/receipt；模拟 owner 仍活动时拒绝接管。
- [ ] A3 `src/harness/providers/compatible.ts` 对接正式 compatible endpoint；composition 仅从本地受信配置读 `{baseURL,model,keyRef,allowModelNetwork,disclosureGrant}`。grant 绑定 workspace/session、endpoint/model、数据类别、预算与有效期；每次 complete/retry 重新验证，不只对首轮验证。密钥仅在固定目的地请求 header；禁止重定向；错误返回固定码，原文不进诊断。正式入口 `agent serve … --provider-config <local-file>`；文件信息不能由 HTTP/模型覆盖。无 grant 或过期必须在 transport 前失败。先交 `agent.get_status` 中性只读工具供 provider 调用；wire 名建议 `agent_get_status`（descriptor 内部 dotted id→固定合法 wire 名，映射一对一，拒绝碰撞）。
- [ ] A4 `tests/integration/harness-compatible-http.test.ts` 启动无费用回环 compatible 服务，正式 CLI 创建 session/目标后发 `message`，观测 POST `/v1/chat/completions`、指定 model、工具 schema、第二次请求包含配对 tool result、最终回执与持久重放。双 grant 少任一项→夹具收到零请求；中途撤权无下一次请求；history 越界/redirect/外域/token 哨兵拒绝。`tests/unit/harness-dependencies.test.ts` 解析实际 TS import 图，另用新进程 module-load 哨兵断言无游戏模块。先 `npm run build`，再 `npm exec -- vitest run tests/integration/harness-core-cli.test.ts tests/integration/harness-compatible-http.test.ts tests/unit/harness-dependencies.test.ts --maxWorkers=1 --minWorkers=1`，最后 typecheck。**A 交付口径：** 可操作的独立控制/模型/恢复入口，尚非全文件与命令产品。

**首包验收 `done-limited`：** [独立复审](../evidence/independent-agent-a-review.md)与[实跑交接](../../harness/independent-agent-handoff.md)是实际范围；A1–A4 为原始验收条款，遇差异以已验证交接为准（无 provider 重试；应用实际只交受限中性 registry；不含文件/命令/检索）。

## B · 真实 Linux 文件/命令隔离底座

**依赖/owner：** A 的 grant、scope、operation、capability 类型稳定即并行；backend owner 建 `src/adapters/workspace/{volume,linux-worker,broker-protocol}.ts`，native worker/固定镜像清单置 `native/harness/linux/`。隔离观察器由测试 owner 独立写。

- [ ] 写 `tests/integration/harness-linux-boundary.test.ts`：同一操作正例能访问声明工具链和本卷；宿主及 sibling 卷文件、宿主 env/FD/凭据、控制 socket、loopback/DNS 与接口皆不可达；进程/输出/工作量/磁盘限额可观测；取消后独立确认整棵作业树停止。故意选择仅 cwd 的负对照应不能通过本门（只用临时哨兵，无宿主真实秘密）。没有符合内核条件时另测明确 `unavailable`、项目 spawn=0，不拿它当隔离正例。
- [ ] 托管卷与元数据分离；按根句柄打开普通对象，拒绝路径穿越、别名/链接/挂载、设备、reparse；只读固定工具链镜像、作业私有暂存、禁 host mounts/网络/继承环境，wall/CPU/memory/PID/output/volume quotas。协议以 operationId/grant epoch/序号/期限绑定 job；stdout 不是控制协议。核查工具镜像来源/许可。operator `workspace import --workspace <id> --from <dir>` / `export --workspace <id> --to <new-dir>` 本地执行，明确 state-dir；失败不污染原卷、不覆盖目标。导入不得与在途作业绕过单写者。
- [ ] 在合格 runner 运行 B 定向套件；停止线：真实 G1/G2 未过则 `exec` 不公开，A/D 中无依赖的工作照常做。不得默默切主机 shell。

### B 的下一包顺序（全部 `not-done`）

- [ ] **B0 · 能力探针（Flash 可领）**：`src/adapters/workspace/linux-capabilities.ts` 定义 `probeLinuxIsolation(): IsolationCapability`，只从可信宿主配置/能力探针选择，验证隔离、只读固定工具链、可封闭通讯、作业资源限制和整树回收均可兑现。首个稳定不可用原因保持 `isolation-backend-unavailable`；先写 `tests/unit/harness-linux-capabilities.test.ts` 覆盖每项缺失与零项目 spawn。探针通过不等于 G1/G2 已通过，不能提前注册 exec。
- [ ] **B1 · 托管卷入口 / 跨进程写互斥（核心 Sol 主写、另 Sol 审；Flash 可领独立导入导出读者/fixture）**：`src/adapters/workspace/volume.ts` 暴露宿主绑定的只读 volume identity 和受限 staged generation，不接受模型传 root、宿主路径或 mount。受控导入/导出成功前不发布；拒绝 symlink/hardlink、设备、越 quota、写者并行、目标已存在。`tests/integration/harness-volume-boundary.test.ts` 独立比较宿主与两个卷的 canary、冲突、撤销与发布前后字节；首版不接 effect ledger，C 接发布闸和持久 witness。
- [ ] **B2 · 真实 worker 和独立观察（复杂核心 Sol 主写、独立 Sol 审；Flash 可领 `tests/integration/harness-linux-boundary.test.ts` 和隔离 fixture）**：`broker-protocol.ts`/`linux-worker.ts` 只接可信卷身份和受限 operation/lease/deadline 租约，caller 无权控制网络/mount/FD/toolchain。清理失败或 job tree 未证明全停即不可复用卷/作业；不允许主机 shell/cwd 退化。先用同一合格 runner 验证正例及无真秘密哨兵的宿主、兄弟卷、FD/env、网络、资源限制、取消和过期边界，随后重启读状态；B 门由独立观察者确认再开放 C 工具。

### R · 独立检索工作包（rev20；不阻塞 B，不接在途 MC 源）

- [ ] **R1 · 本地 keyword，Flash 可领**：中性 `src/harness/core/knowledge-source.ts` 固定 scoped `search`/`read` 契约；受信宿主按许可索引有界版本化 corpus，扩展同一 registry 的 strict 非空 schema；默认工具列表无检索。独立测试对照另 scope 有/无时公开分页、count、read 全相同；过期/version mismatch 无数据；实测 UTF-8 序列化限额、迭代次数和 citation ID。MC 适配器不得成为 Core 依赖。
- [ ] **R2 · 上下文及披露（R1 后）**：隔离 `knowledge-context.ts`，按权限/版本过滤后做预算、去重和引用；新增 per-round `knowledge` 披露类，缺授权目标 transport 不接收知识。正例先用本地可证 corpus/回环，负例检查外部哨兵为零；旧 chat/history grant 不能继承检索授权。
- [ ] **R3 · 可选向量**：本地 vector/hybrid 需要独立授权开关和测试；远程 embedding 再用单独 grant 和持久额度。无审批无传输；没有 fixture 证明时唯一公开状态仍为 `not-done`，不做默认降级到云端。

## C · 首个完整纵向切片：修复项目并运行测试

**依赖/owner：** A 的构建入口、canonical loop 与 B 合格的真实 backend；integration owner 将 descriptor `fs.read,fs.patch,exec.run` 接到同卷、经授权工具列表与 invoke，固定 wire 名 `fs_read,fs_patch,exec_run`。不引入第二个执行 owner。

- [ ] 写 `tests/integration/harness-standalone-cli.test.ts`：operator 本地显式导入失败的加法项目，独立 attach 设 goal、发 message；回环 compatible provider **根据真实工具失败内容**选择读源码、patch、再测试。校验输出先非零且命中已知断言、后零；只读新进程导出比对源码与不变测试文件 hash；相同 requestId 重发不再次 exec。操作日志只保留结构化状态，UI/receipt 不泄露源文。无游戏、无付费调用、无 shell-as-test-fixture。
- [ ] `src/harness/storage/operations.ts` 与 `volume.ts` 同步：prepared/dispatch barrier 持久后才做可能生效的操作；同工作区提交与 pause/revise 在一个 owner 序列化的**发布闸**上仲裁；闸内核对 grant/generation/goal revision/expected base 并完成原子 volume publish 或持久 fence，操作后确认再发成功回执。持久 witness 绑定 opId/requestHash/base/new；另行结算 SQLite，别把它们当同一事务。挂起/修改目标已成功后，旧代即使晚到也不可发布，之前已发布凭 witness 报告而非撤销。
- [ ] `tests/integration/harness-volume-reopen.test.ts` 在真实 publish 前阻挡旧 op→正式 pause 或 revise 返回→放行旧 op→卷不变；反向先 publish→pause/revise→仍清晰报告已提交；模拟 persist fence 失败不能成功应答。分别在 barrier 前/后、publish 前/后、settle 前后杀测试 owner 后重开，比较 DB、独立卷和作业数；若资源未证实释放只给只读诊断，不删除不明锁。提交证据不足返回 `unknown`，不能重跑。
- [ ] 构建后按设计 §8 三个测试文件串行；执行一次不注入内部测试接口的 CLI/HTTP happy path。成功仅证明实际隔离 Linux、受限模型夹具、读/patch/exec 与可靠恢复；不宣称所有文件原语、Windows 或模型智能。

## D · 完整卷操作、会话与操作员恢复

**依赖/owner：** C 的同卷发布/witness 完成；文件组和会话组分工，不能绕过单一写闸。增 `src/adapters/workspace/file-tools.ts`、`src/harness/core/recovery.ts`；复用而非另建 registry。

- [ ] `tests/integration/harness-workspace-files.test.ts` 先测普通/二进制分段 read/write、metadata/stat、list/search 分页、mkdir/move/remove/显式递归、multi-file patch 全成全败、同名目标 CAS 冲突与卷满。负例覆盖 import/export 的别名、树中 entry 替换、大小写/Unicode 与 root 删除。不确定时拒绝；无跨卷隐式 copy+delete。
- [ ] `tests/integration/harness-session-recovery.test.ts` 经 CLI/HTTP 查询 status、执行中 revise/pause、resume/cancel、断线重连 SSE；目标/授权变更后旧 provider 响应不派发、不提交，未知不 replay。支持有界 history/工具组、每次调用重验披露、显式 clean handoff 与长期 owner，读不到总数不显示 0。现场重开、比较恢复前后真实卷和收据；单 worker 跑 D 定向及 B/C 回归，全套离线、typecheck、build 串行。

## E · Minecraft 可选适配器，旧入口不双派发

**依赖/owner：** C 稳定即可做只读桥接；D 的 receipt/fence 稳定才迁写。MC owner 建 `src/adapters/minecraft/{descriptors,context}.ts`，限度修改 `src/agent/router.ts`、`src/execution/factory.ts` composition。游戏 executor/effect ledger 保持 MC 唯一写 owner。

- [ ] `tests/integration/harness-minecraft-adapter.test.ts` 红测：无插件无 MC 模块/工具；安装插件但 candidate/arm/unresolved → 游戏写拒绝；相同 ID 只派发一次且必须独立效果确认。先切 read/context，再逐个 mutation 切；不 shadow 双写。同步运行既有 `tests/integration/{server,quarry-reopen}.test.ts` 和 `tests/unit/assembly-review-regressions.test.ts`，原能力 gate 默认关。用户能选择 standalone 或旧游戏入口；不重建 RC4、不访问游戏。

## F · Windows 普通用户免 npm，逐能力交付

**依赖/owner：** Platform owner 可在 A 后先做普通用户只读检测、中文文案与打包设计；发布须 A–D 已验证、已有可授权 backend/镜像及真实 Windows runner。新建 `packaging/windows-harness/` 与 `src/adapters/workspace/windows-detect.ts`，不改 `packaging/windows-offline/` 发布物。

- [ ] `tests/packaging/windows-harness-detect.test.ts` 注入无权限、无虚拟化、不可用/哈希错误/旧版本场景；确保检测只读、不提权、不启系统功能、不下载、不启动项目命令，返回稳定中文操作建议。默认提供一个双击入口，自动检测无需用户挑引擎；安全文件后端若另证通过可单独开放，不能以管理可用/镜像存在宣告 exec 可用。
- [ ] 不可变 commit 构建便携 Node+ABI 匹配 SQLite+host+broker+合法镜像的独立 ZIP，manifest 钉依赖/工具链/SHA；输出实际包 hash，不覆盖游戏 RC。准备 `tests/windows/harness-offline.test.ts` 和支持/不支持两类实机现场脚本，覆盖无 npm、普通用户、断网、无 UAC 的同一 `workspace create/import→serve→attach→C→cancel→reopen/export`；在有后端目标机重跑 G1–G3，缺后端验证 exec 不可用且无项目进程。**实机缺失即列 Windows `blocked-external`；实现或镜像缺件是 `not-done`，不可归因于用户。**

## 交付裁决

按 A 首个独立核心→B→C 首个真实文件/命令→D 完整卷与恢复，并行预研 E/F，达成依赖后验收。某平台缺件不阻断其余独立项。每阶段交付来源 commit、正式复现命令、实际结果与精确禁止推论；真正运行过的产品能力才标 `done-offline`/`done-limited`。此计划不要求进一步用户审批，实施者直接从 A1 的红测试开始。