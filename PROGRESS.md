# 当前进度与验证（唯一当前状态文件）

- **done-limited** · B2 私有 job 暂存：锁内复制绑定的 B1 代，单进程内有界读写，完成时仅返回绑定原代的待验证差异元数据；原树和后继代不变。异常 authority 固定码脱敏，撤销/到期/关闭拒绝迟到结果，重绑定不清理替换目录。独立 Node22 隔离树 typecheck/build、35/35，另跑精确配额、排队写、关闭竞态及清理身份对照。无提权、项目启动或发布；通用 worker、G1/G2/G3 和 C 发布闸仍 `not-done`。[合同与复审](docs/harness/b2-job-stage.md)

- **done-limited** · MC 采石跨目标验收：脚本经正式模型工具采集、记录已验证锚点并离开；新 runtime、目标及 body epoch 下用同一 SQLite 锚点实际返回，封堵则不确认。独立 Node22 隔离树三文件 9/9，撤销封堵的负对照按预期失败。仅锚点/执行效果记录持久化，世界、位姿和库存由夹具重建；不验证真实模型、游戏连续运行或 Windows。[验收说明](docs/minecraft/mc-quarry-cross-goal-acceptance.md)

- **done-limited** · MC 模型变化摘要：受信绑定帧的目标相关变化有界发送；按真实会话、目标修订及 body 身份分区，确认凭证绑定实际请求条目，失败/取消/迟到不误消费，正常确认后同帧不重复。续轮独立分区，不重放确认动作。独立 Node22 仅叠冻结 MC 包的隔离树 typecheck/build、46/46；作者同一冻结摘要的共享树全套 139 文件、1253 通过、14 个 Windows 条件跳过。仅 synthetic/fixture；无真实 26.3、外部模型或 Windows 证据，不涉及打包。[摘要说明](docs/minecraft/mc-change-summary.md) · [独立复审](docs/superpowers/evidence/mc-change-summary-independent-review.md#独立终审按实际请求确认)

- **done-limited** · 可选 MC 声明知识接独立 Harness：默认不加载 MC 模块，需显式受信配置、许可及固定 release ID/version；仅授权 scope/namespace 影响检索和来源计数。搜索、读取、引用及注入保留证据等级，缺证或 `none` 的 reference 不宣称验证。独立 Node22 干净树全量 TypeScript 检查、构建、定向 28/28；另外修改独立夹具以显式 `none` 重跑两个正式 CLI 回环对照，2/2（非另计覆盖）。仅关键词、无实时世界或真实模型调用，未验证真实发行数据或许可。[操作说明](docs/harness/mc-knowledge-adapter.md) · [独立复审](docs/superpowers/evidence/harness-mc-knowledge-independent-review.md)

- **done-limited** · Windows 离线 launcher：合成 3D smoke 要求有效且严格推进的后继帧、库存 `0→1`、已确认执行与效果，先记录 `STOP_OK` 再报 `SMOKE_OK`；独立 slot-only TCP 回环仅证明真实本机转发及 `partial`/未知总库存。独立 Node22 定向 7/7、固定源码构建及实际 staging 布局反例通过（版本缺失/无效/不前进、关闭或停止报告失败均不报成功）；随包说明已核对。作者的 1188 通过/14 跳过、E2E 5/5、Python 3/3 属于前 R3 候选。vendor 已核固定摘要，本轮未组装/上传 ZIP、无 Windows 或真实游戏运行。**not-done** · 以合入 SHA 另跑合并树 typecheck/build、单 worker 全套离线及串行 E2E/Python。[证据与交接](docs/harness/packaging-smoke-3cfcdb4.md)

- **done-limited** · 独立 Harness R3 显式本地向量/混合检索：默认词面、零 embedding 请求；仅数字回环、拒绝重定向，按授权分区正文摘要和向量快照绑定索引与游标。撤权/到期/取消不返回迟到正文或降级正文；真实故障降级按词面阈值，完整 JSON 含降级字段按预算分页。独立 Node22 在 `3cfcdb4` 仅叠 R3 的干净树运行全量 TypeScript 检查、构建和定向 26/26（含 1638 B 分页、503 注入阈值）。**blocked-external** · 真实本地模型质量未验，需已有许可的模型；fixture recall 不是模型指标。**not-done** · 远端 embedding、ANN；本地 MC 适配器是下述独立的 lexical-only 链路，不接 R3 向量。[配置与限制](docs/harness/r3-knowledge-semantic.md) · [独立复审](docs/superpowers/evidence/harness-r3-independent-review.md)

- **done-limited** · 独立 Harness R1/R2：可信本地语料的 4 MiB 单 fd 限额、分区关键词 search/read、逐轮 `knowledge` 授权与整轮派生 history 控制。自动注入默认关，授权时可主动检索；不连接 MC 源。独立 Node22 定向 13/13（正式 CLI 静态 grant 与同进程可变测试 grant 的回环字节分开）；作者定向 38、回归 48（有交叠，不累加），build/typecheck。未验证真实模型、全仓或 R3 向量。[配置与范围](docs/harness/r1-r2-knowledge-retrieval.md) · [独立复审](docs/superpowers/evidence/harness-r1-r2-independent-review.md)

- **done-limited** · MC S04 定向回归：修正模拟挖掘 sink 遗漏 `beforeDispatch` 的夹具前提，沿真实技能/网关调用链核对超时、取消及派发异常均不会确认；SQLite 关库重开只证明待定行持久化，恢复不重放由独立 C2 用例验证。独立 Node22 复跑 S04 + C2 29/29；移除取消调用后反例因归因为超时而失败。作者定向 46/46 + typecheck；仅离线夹具，非全仓、非实机，无生产代码改动。[证据与边界](docs/harness/mc-s04-gateway-fix.md)

- **done-limited** · Harness B1→B2 可信只读 pin：同卷共享 inode 锁内按租约绑定 current，消费至多一个 64 KiB 文件，FD 3 只传正文，交付前复查 owner/epoch/generation/deadline；原生 broker 死亡和关闭释放锁，不公开路径/FD/模型工具、不派发项目。独立 Node22 定向 9/9，并验证 64 KiB 边界、读后到期和在途撤销不返回字节；作者 23/23 + build/typecheck，非全仓。**not-done** · job stage、真实 worker/cgroup、完整 G1/G2/G3、C 发布闸和 `exec`。[接口与证据](docs/harness/b1-b2-pinned-read.md)

- **done-limited** · Harness B0 本地 `agent doctor`：仅检查操作者选定的 Linux 受信声明；16 KiB 上限及单非阻塞 fd，拒绝 FIFO、链接、不可信祖先和原始 `..`，仅返回固定脱敏字段。独立 Node22 三种真实 CLI 路径对照通过；作者定向 58/58、build/typecheck，非全仓。只反映声明，不证明内核能力。B1 受限托管卷、B2 固定 canary 已分别落地；完整 G1/G2、通用项目 worker 与 `exec` 仍 `not-done`。[用法与限制](docs/harness/b0-isolation-capability-probe.md) · [独立复审](docs/superpowers/evidence/harness-b0-independent-review.md)

- **done-limited** · Harness B2 固定 Linux canary：普通 UID 的真实 namespace 内运行源码构建的固定程序；只读工具、隔离合成宿主/兄弟/控制路径与 env/FD、拒绝网络和有界私有暂存，另有 host 对象 lease、严格帧序和不可用 admission。独立 Node22 定向 4/4；作者定向 17/17，非全仓。无可信 cgroup v2 委派时项目派发为零；标称已配置也未接 worker。**not-done** · 任意项目 worker、job stage 接入 B1、合格 cgroup/整树回收、G1/G2、持久效果以及 `exec`。[实际范围](docs/harness/b2-fixed-canary.md) · [下一包（不等 cgroup 的卷桥及 R1/R2）](docs/superpowers/plans/2026-12-08-harness-b2-worker-slice.md#next-offline-packages-not-gated-on-cgroup-availability)

- **done-limited** · Harness B1 本地托管卷：Node22 operator 专用入口 + 预装 C17/Linux UAPI 工具链构建的 native broker，仅可信同 UID 父路径与支持的同一根挂载本地 ext（验收 ext4）。隔离 inode lease、no-replace 导出、私有带标记代提升和原子指针；独立实际 SIGKILL crash 定向 6/6（标记前、指针前后、接管与未知 inode/字节保留），作者定向 15/15 + build/typecheck；无全仓、断电/device/bind 或恶意同 UID 安全证明。**not-done** · B2 只接可信授权卷身份并另证 G1/G2、整树回收；不开放 `exec`，不声称 C 发布闸或共享 CLI 已集成。[入口、工具链与 B2 交接](docs/harness/b1-managed-volume.md) · [独立复审](docs/superpowers/evidence/harness-b1-managed-volume-review.md)

- **done-limited** · MC 本地声明知识适配器：可信导入阶段校验并按额度建立不可变授权视图，未准备不查询；词法搜索、整槽 ID 点查和 UTF-8 分块，按实际响应字节限额，定长认证游标绑定视图/代；只针对既有 18/30 文件、3332 facts 的离线研究子集。实施方 Node22 定向 74/74、build/typecheck；独立最终 26 个定向通过（含实际长 ID、跨 scope/代、整槽、有界准备和失败原子性），未跑最终全仓，S04 同失效独立见于无适配器基线。**not-done** · 无生产接线、Harness 注册、远程或向量；**blocked-external** · 完整 26.3 材料/再分发权未审结。[模块合同](docs/knowledge/mc-knowledge-source-adapter.md) · [独立复审](docs/superpowers/evidence/mc-knowledge-source-adapter-review.md)

- **done-limited** · 独立 Harness A：Node22 本地 CLI/回环 HTTP、配对、作用域回执与目标世代、SSE、单 owner 接管、按轮类别和持久请求额度授权的 compatible provider。首答只在普通首次响应；持久回执不含 prompt/答复，刻意持久化的只有目标文本。停机受理与终态分开，SQLite 释放错误仍关库、返回固定失败码及非零退出。实施方定向 10 文件 47/47、fresh typecheck/build；独立本轮定向 6/6（真实 DB trigger、关库、正常 idle、接管、新 owner 不受历史重放影响）。只验证本机/注入或回环模型，无实网模型、Windows 或联合全套验证。**not-done** · 真实 workspace 隔离底座 B、独立知识 `search → read`、上下文权限/版本/预算/去重/引用及全部向量模式均未交付；`exec` 明确不可用。[入口和验证](docs/harness/independent-agent-handoff.md) · [独立复审](docs/superpowers/evidence/independent-agent-a-review.md)

- **done-limited** · MC 局部快照、路线和收获反馈：只用受信本地 fixture 的绑定帧；移动提交点与停止/释放后都要求实时见证，仅能异步观测的端口仍可读但不授权移动或确认到站。Paired HTTP/SQLite 对照同源整帧库存增长可确认、TCP 单槽仅 partial、迟到/丢证已派发为 ambiguous 且不重派；合法 checkpoint v1 保留只读续轮，未知库存不写成计数。Node 22 隔离基线叠加冻结 30 文件：实施方 typecheck/build、15 文件 221/221；独立复核 30 文件哈希及 5 个定向用例。未运行并树矩阵、实机、游戏或真实输入。**blocked-external** · 实际 26.3 PLAY 权威 codec、完整观察和真实动作反馈仍缺证。[复审与实跑 RED](docs/superpowers/evidence/mc-snapshot-navigation-feedback-review.md) · [冻结验证](docs/superpowers/evidence/mc-snapshot-navigation-feedback-fix.md)

- **done-limited** · Windows x64 离线 RC4（源码 `0082c73bce9816f013aea2a68baee8b668e48ac6`）：从固定提交在 Linux 断网命名空间构建，ZIP 71,171,680 字节、SHA-256 `49431e0b905b2d588618ba786652603eca9fa15814d940b014ae61ce75239a1c`；8,216 唯一条目、321 dist SHA、双入口与 ZIP 内 launcher 的独占 `runs/<UUID>/report.log` 已核对。Node 22 typecheck/build/test:web、全量离线 963 通过/14 Windows 条件跳过、Python 3/3。RC3 保持原样，Windows 用户实跑证据仅属 RC3；RC4 尚未在 Windows 实测。这是合成测试包，不提供单人世界观察。[RC4 证据与产物](docs/superpowers/evidence/windows-offline-rc4-0082c73.md)

- **done-limited** · Windows 离线启动器每次有效选择独占 `runs/<UUID>/`，只输出本次 `report.log`（基线 `efd0903`）。无效输入不创建；路径冲突或报告创建失败不覆盖、不回退、不启动子进程；运行中的报告故障不改变子进程清理语义。Linux Node 22 验证中文/空格、同目录重复、跨解压目录、冲突和实际合成 CLI；未运行新版 Windows CMD。本次只改源码，RC3 仍为 `logs/<UUID>.log`、无需用户重测。[证据](docs/superpowers/evidence/windows-offline-run-directory-efd0903.md)

- **done-limited** · Windows RC3 用户实跑（核对基线 `9cc233a`）：四份报告中一份环境自检、三份完整合成回环，验证用户机器上的 Windows x64 便携 Node/SQLite、诊断、模拟采石和正常退出；不证明 Minecraft 版本/真实动作、断网状态、Defender/组织策略，不含独立菜单 `2` 记录。下方 RC3 未实测表述指打包时的验证范围。**blocked-external / not-done** · 可信 26.3 游戏只读观测并非仅缺包装；raw relay 不能解读加密登录后的 PLAY，候选数据不是可信 body，普通单人整合服不经过外置 relay。不必启动游戏、开 LAN 或改安全配置。[源码与回报证据](docs/superpowers/evidence/windows-rc3-user-readonly-readiness-9cc233a.md) · [Windows 用户说明](docs/user-testing/windows-rc3-user-followup-9cc233a.md)

- **done-limited** · 当前交付说明包（`4249c1e`）：新增 [current-delivery-4249c1e.md](docs/user-testing/current-delivery-4249c1e.md)，汇总 Linux source 与 Windows RC3 分界、RC3 SHA/不含 workspace note、默认端口/DB、pairing、稳定 scope/body/provider/gates、accepted/confirmed/unknown/ambiguous/拒绝语义、workspace note Linux-only stdin/CLI/HTTP 合同、Windows 未实测、外部门槛和秘密上传禁令。未改产品或 RC3；轻量 help/diff-check 已通过。

- **done-limited** · 文档/正式 workspace.consult 使用路径一致性审计（`b9d1abb`）：README、离线用户测试、Windows 离线指南均未把 workspace note 误写成普通 Web/Windows 功能，也未建议 stale command、错误参数、重启 replay 或无笔记启动；该能力保持 Linux/source-only，paired loopback、完整 scope、stdin ≤4096 bytes、固定 `explore/gather/unspecified`、CLI/HTTP consult/cancel 合同已由源码实现。Node22 build 与 `serve --help`/`attach --help` 检查通过；未改功能、未扩 Windows ZIP、RC3 不含 workspace note。[审计证据](docs/superpowers/evidence/workspace-note-docs-b9d1abb.md)

- **done-limited** · workspace note 后本地 Web/HTTP 浏览器回归（源码基线 `1866ae2`）：Node22.23.4、Playwright1.64.1、UV_THREADPOOL=1、单 worker。完整 Playwright **5/5**：普通 pairing/status/executions、执行/效果/cancel/pause/SSE、CLI/Web 同一 owner 均通过；workspace Web 回归确认普通 UI/HTTP 不暴露 workspace note/tool/正文、无页错、无跨域请求、无横溢。既有 360/768/1024 tab contrast/geometry 全通过（DOM/computed-style，不是截图比较）。无 workspace Web 控制入口，功能在 authenticated HTTP/CLI 层验证；RC3 未改。[Web E2E 证据](docs/superpowers/evidence/web-e2e-post-workspace-1866ae2.md)

- **done-limited** · workspace note 后最终离线/Web 收口（源码基线 `456c33a`）：Node v22.23.4、`UV_THREADPOOL_SIZE=1`、单 worker 串行。typecheck、build、test:web 均通过；全量 offline **105 files / 963 passed / 14 skipped / 977 total**，14 项仍为 Windows platform skips，未新增或削弱 skip。workspace integration 在全量中 2/2。仅 Linux simulated/paired loopback；RC3 未包含、未重建，未运行 Windows/游戏/外部 provider。[最终证据](docs/superpowers/evidence/final-post-workspace-456c33a.md)

- **done-limited** · Ephemeral workspace note consult（基线 `ae34632`）：paired loopback serve 的显式 stdin（严格 UTF-8、非空、无 NUL、≤4096 bytes、5s timeout）绑定完整 stable scope，默认关闭；私有 strict `workspace_read_note {}` + 独立 deterministic local selector 只产生 `explore/gather/unspecified`，不接宿主 FS/网络/任意 transport，不进入普通/scheduler/resume 或 durable receipt/event。正式 authenticated command/attach、reserved ID（128 无驱逐）、重复/注入/未配对/非法编码/超限、note/scope/body fence 与重启不 replay 已验证；workspace 2/2，相关 provider/control/server/attach 62/62，typecheck/build/diff-check 通过。仅 Linux simulated/loopback，非通用模型，未验证 Windows/真实游戏/外部 provider。[workspace note 证据](docs/superpowers/evidence/workspace-note-ae34632.md)

- **done-limited** · Windows x64 内部 RC3（源码 `1dc38b48b549d96798fb4c972e90d2593e37affc`）：在无网络命名空间使用原始固定 vendor 与 npm 缓存完成不可变构建。ZIP 71,161,001 字节，SHA-256 `5558d7e5f0122afc5254d44811df73438d39e7ea5d8d5e5e91d5e2737f7e4327`；8,210 唯一条目 CRC 正常，独立重编译 315 个 dist 文件逐字节一致，中文入口 UTF-8 文件名/ASCII CRLF 脚本及双入口哈希已核对。包位于仓库外；未改 RC2。Windows 双击、便携 SQLite 和 Defender 未验证。[RC3 交付证据](docs/superpowers/evidence/windows-offline-rc3-1dc38b4.md)

- **done-limited** · Windows 中文双击入口（基线 `5f28606`）：打包源码新增 `开始离线测试.cmd` 与独立环境自检，保留英文入口、日志阶段码和关闭路径。测试由临时不可变 Git export 走真实 stage/ZIP，核对中文 UTF-8 文件名、ASCII/CRLF CMD、双入口哈希，并实际运行 Linux staged Node 菜单；Python 3/3、Node22 定向 32/32、typecheck/build/diff-check。原始 vendor 缓存 SHA 均匹配；本项验证未生成发布 ZIP，未运行 Windows 双击、便携 SQLite 或 Defender。[中文入口证据](docs/superpowers/evidence/windows-chinese-launcher-5f28606.md)

- **done-limited** · 显式跨进程模型轮续接（基线 `f16a903`）：文件 SQLite v9 只存有限、已配对的工具证据，并按稳定 scope、活动目标修订、原回执 ID/hash 和 owner 校验。独立 Node/正式 HTTP+attach 证明旧请求仍为 `unknown`、重放不再派发；新 owner 发起独立只读决策，服务端拒绝新 ID 的重复写，fixture sink 只落一次。SQLite seal/commit 故障只发布已提交的 `unknown`；可检测的 stale-lock 交接无恢复资格，目标修订、pause/stop 后的迟到 provider 回包不完成恢复。Node 22.23.4 typecheck/build/diff-check 通过；单 worker 全套 104 文件、961 passed、14 skipped（Windows 平台条件），新增跨进程套件 24/24。仅注入 transport/sink，不恢复 opaque session，未验证真实游戏、原生输入或外部 provider。[跨进程续接证据](docs/superpowers/evidence/model-turn-checkpoint-f16a903.md)

- **done-limited** · 用户测试与可分享报告（基线 `5e898cb`）：手册增加最小报告模板、独立运行与失败记录指引，明确禁止上传原库及旁车、trace、完整终端输出或配对凭据。Linux 真实 launcher 预检拒绝回归覆盖两份解压目录隔离、固定报告内容及不泄露凭据/路径哨兵；无产品代码改动。Node 22.23.4 定向 29/29、typecheck/build/diff-check 通过；未运行 Windows 或游戏、未重建包。[报告证据](docs/superpowers/evidence/shareable-offline-reports-5e898cb.md)

- **done-limited / blocked-external** · Windows helper/OS input 与 body boundary 安全合同审计（基线 `cb2022e`）：allowOsInput/allowScreenCapture/upstream/auth 默认关闭；无 helper、错误 token/response、过期 lease、失焦、进程异常、watchdog/timeout、release/stop uncertain 均不得伪称输入成功或 clean cleanup。Helper 具备 request deadline、无 input 自动重试、request-id/epoch/generation/sequence/dedup、held-input replacement、release-before-shutdown；Bridge/Runtime 在不确定清理时撤 admission、保留 uncertain interlock/ownership，诊断脱敏。Node22 单 worker 53/53、typecheck/diff-check 通过；未运行真实 SendInput/桌面截图/Windows helper/游戏，原生行为 blocked-external。[Windows helper 证据](docs/superpowers/evidence/windows-helper-boundary-cb2022e.md)

- **blocked-external** · 真实 Minecraft 26.3 observer/codec/projector readiness 审计（基线 `094959b`）：raw relay 原字节转发、observer tap 隔离、首 handshake 可选重写且后续字节原样、bounded framing/decompression、session/epoch/gap projection fences 已由离线回归验证；未知/错误 packet、版本、handshake fail-closed，不伪装支持。26.3 profile 固定 protocol 777/data 5023 但仍 candidate，当前 fixture 是 legacy 1.20.4/protocol 765；缺真实 26.3 corpus/JAR、live Java client/server、item components/auth/physical observation，明确 blocked-external/not-done。Node22 bridge/framing/relay/observer 53/53、typecheck/diff-check 通过；未下载或启动游戏，无源码修复。[26.3 readiness 证据](docs/superpowers/evidence/observer-codec-readiness-094959b.md)

- **done-limited** · 最终 S01–S09/FEC-01…61 文档与交付对账（基线 `0539fab`）：对照 implementation handoff、PROGRESS、final-audit 及全部包证据，映射 S01 done-offline；S02 done-limited；S03 blocked-external；S04 done-offline；S05–S08 done-limited；S09 full external acceptance not-done。FEC 状态与证据一致，跨进程 model-turn continuation 明确 not-done。README/Windows/offline guide 与当前 CLI 入口核对：serve 默认 3000+pairing、no-pairing 仅 loopback-open、client-offline 强制 paired loopback、credential 用 env/file、provider network 默认 off、fixture/synthetic/RC2 不冒充真实 MC。Node22 build + 轻量 CLI help smoke、diff-check 通过；未重跑重负载，无产品代码改动。[最终文档对账证据](docs/superpowers/evidence/final-s01-s09-doc-audit-0539fab.md)

- **done-limited** · Windows 离线包可重建/当前源码交付审计（基线 `4d6126a`）：当前 HEAD `4d6126a3...` 与历史 RC2 来源 `9d2df8f8...` 的路径差异仅 root README；package.py/launcher/lock/user guide 未漂移。builder 强制完整 commit SHA、fresh export/temp、拒绝 dirty/shared dist/node_modules，锁文件/Node22.3.4/ABI127/native PE/hash/manifest 均有校验；用户手册明确 mode1 synthetic smoke、mode2 doctor、SHA/完整解压与未含真实 Minecraft/输入/截图/服务器/model network。Node22 packager/launcher/CLI/diagnostic 36/36、Python packager 3/3、typecheck/build/diff-check 通过；仓库无当前 ZIP，故不伪造 checksum。无需 RC3：生成需 vendor archives，且不能替代 Windows 实测；Windows/Defender/组织策略仍 external。[Windows package 证据](docs/superpowers/evidence/windows-package-current-source-4d6126a.md)

- **done-limited** · SQLite schema/migration 5–8 与跨进程 scope/CAS/恢复审计（基线 `744f882`）：future schema 版本 fail-closed 且不改文件；v4/v7→v8 有 WAL-inclusive backup、逐版本事务、失败回滚/重开；v5 不猜 unresolved scope，v8 隔离缺失/冲突 scope；独立 file-backed stores 的 scope read 不串数据。Node22 单 worker 43/43、typecheck/diff-check 通过；无产品修复，未证明 Windows/游戏或任意外部 SQLite writer。[Schema/CAS 证据](docs/superpowers/evidence/schema-migrations-cas-744f882.md)

- **not-done** · Workspace 原型→正式 ToolRegistry/agent execution 边界审计（基线 `c7e7a56`）：正式 ToolRouter/provider loop 是闭合 `argsByTool` + switch 合同，当前没有 `workspace.read/search` schema、稳定 root/account scope、admission 或生产接线；真实 Router 调用返回 `unknown-tool` 且原型 audit 为空，证明不能绕过 Router。未直接接线或发明权限合同，原型仍仅限 explicit-root 离线测试。Node22 单 worker 75/75、typecheck/diff-check 通过。[Workspace 边界证据](docs/superpowers/evidence/workspace-toolregistry-boundary-c7e7a56.md)

- **done-limited** · 最终离线/Web 收口（基线 `177e48d`）：复核剩余可离线项后未发现可证伪的 P0/P1 UI/HTTP 状态缺陷，未做泛化视觉或无效修复。Node22.23.4 单 worker：应用 typecheck/build、Web typecheck/Vite build 通过；全量 `test:offline` **102 文件、931 passed、14 skipped、945 total**；`git diff --check` 通过。覆盖正式 HTTP/SSE、Web execution presentation、restart/resync、slow-reader、scope/status、provider gate、action/recovery 与本地 fixture 集成。14 skips 为平台/Windows 条件，未升级为产品证据；浏览器视觉、真实 Java/26.3 observer、Windows helper、外部 provider、跨进程 model continuation 仍受限/外部。[最终离线/Web 证据](docs/superpowers/evidence/final-offline-web-closeout-177e48d.md)

- **done-limited** · Agent provider/network gate 与能力矩阵 truthful boundary 审计（基线 `6a77a98`）：默认 network off；无 provider 的 allowModelNetwork、禁用 gate 的 provider、缺 key/model、client-offline/loopback 非本地组合均拒绝；injected transport/simulated 只报 fixture/offline，不冒充 live network。provider/status/capabilities/CLI 报告矩阵无误报。Node22 单 worker 65/65、typecheck/diff-check 通过；未调用外部模型/网络，未发现产品缺陷。[Provider gate 证据](docs/superpowers/evidence/provider-network-gate.md)

- **done-limited** · Active goal 自动续跑/paused scheduler wake 与 interlock 安全重启审计（基线 `441bdcf`）：正式 GoalManager/TaskScheduler 仅选择当前 resolved scope 的 active goal；paused/unresolved/foreign goal 不唤醒，wake coalescing 与 generation stale-wake 保护保留。Runtime 启动 owner→SQLite 前置检查，非 clean interlock 拒绝，pending receipt 先恢复；clean shutdown 写 clean 并释放锁，uncertain 保留 owner 防并发接管。Node22 单 worker 45/45、typecheck/diff-check 通过；未使用游戏或付费 API，未发现产品缺陷。[Active scheduler/interlock 证据](docs/superpowers/evidence/active-goal-scheduler-interlock.md)

- **done-limited** · ActionGateway/EffectCoordinator accepted→prepared→dispatched→confirmed/unknown 与迟到回执审计（基线 `bdd244e`）：正式 skills/quarry HTTP/ledger/recovery 已验证 accepted 不等 effect confirmed；prepared 未过 dispatch barrier 不确认；unknown/ambiguous/cancel/timeout 不提升为 confirmed；scope/epoch/gap 观察不绑定时保持 unknown/ambiguous；迟到 confirmed 以旧 revision 被 CAS 拒绝且不重放。新增 late-receipt regression；Node22 单 worker 102/102、typecheck/diff-check 通过，未用真实游戏或外部 provider，未需产品修复。[Action ledger 证据](docs/superpowers/evidence/action-gateway-ledger.md)

- **done-limited** · 跨进程 model-turn continuation / 活动目标重启续跑审计（基线 `b816218`）：SQLite goal/execution/effect/receipt 可恢复，活动目标可按当前 scope 在新进程重新规划；ProviderSession/AgentLoop transcript 与 provider continuation 不持久化，因此跨进程模型轮 continuation 明确 **not-done**，不伪称为 continuation。中断轮次为 `model-turn-incomplete`，unknown receipt 重放不调用 provider/不重复动作；paused goal 不自动唤醒。Node22 单 worker 48/48、typecheck/diff-check 通过；仅注入 provider/body fixture，未证明付费 provider 或真实游戏。[Continuation recovery 证据](docs/superpowers/evidence/model-continuation-recovery.md)

- **done-limited** · Knowledge importer/research evidence 边界审计（基线 `3f644a1`）：30-file manifest/recheck 与 3,344 coverage 仅作声明覆盖；raw local files 缺失时 30 files missing、imported counts null、facts=0、external sample `not-run`。错误 hash/manifest/recheck/缺引用、无 owner publish 均 fail-closed，不生成 verified release 或改运行库；验证与 publish/activation 合同实测。Node22 单 worker 31/31、typecheck/diff-check 通过，未下载/发布外部知识；未发现需产品修复的过度宣称或无效门禁。[Knowledge importer evidence](docs/superpowers/evidence/knowledge-importer-boundary.md)

- **done-limited** · 候选观察 stale-age/epoch freshness 护栏复核（基线 `f5e181f`）：正式 ToolRouter/observer 路径已验证 current/non-gap、UTC age、body/connection epoch 和 exact scope 分层拒绝；stale/unknown 不降级为 false/成功，epoch 变化的 action settle 为 ambiguous，不能重放未知动作。确定性 fixtures 覆盖 fresh success、stale-age reject、epoch change、scope mismatch、reopen/取消边界；Node22 单 worker 86/86，typecheck/diff-check 通过。未做泛化重构，未碰 CAS/owner/doctor/browser/Windows/chat。[观察 freshness 证据](docs/superpowers/evidence/observation-freshness-review.md)

- **done-limited** · Remember 目标版本 CAS（基线 `bd36e95`）：绑定目标的 remember place/scope 写入在同一 `BEGIN IMMEDIATE` 事务内校验 goal id+expected revision；第二 SQLite 连接先推进目标后，旧版本记点冲突且不写 place/index；无目标记点合同不变，未改变异步观察或 cancel execution 语义。Node22 定向 remember-admission/memory/integration 53/53、typecheck/diff-check 通过；覆盖为确定性第二连接 gate，不是运行中第二 writer 修改演示。[Remember CAS 证据](docs/superpowers/evidence/remember-goal-cas.md)

- **done-limited** · Workspace 工具安全原型（基线 `82324e4`）：确认 `WorkspaceToolRegistry` 尚未接入正式 ToolRegistry/agent 执行链；只收紧离线原型的 root realpath、路径穿越/符号链接、目录 entry readdir/stat/read 错误隔离和文件/字节/深度预算，未知或权限样错误按条目 fail-closed 且不丢同目录合法兄弟。未声称生产接线或 `openat` 原子保证。Node22 单 worker workspace+assembly+truth 46/46，typecheck 通过。[Workspace 安全证据](docs/superpowers/evidence/workspace-tools-safety.md)

- **done-limited** · 数据库 owner 身份防御（基线 `a1a1e10`）：Runtime、mutable utility/demo 与 SQLite 打开统一 native canonical path；既有目录/文件 alias 得到同一 sidecar，无法判定、非 regular、悬空 alias、硬链接多链接和 `:memory:` 按合同 fail-closed；readonly doctor/trace 不取 owner，缺失库不创建，既有父目录创建与 clean/interlock 拒绝保留。Linux Node22 定向 10 文件 122/122、typecheck/build 通过；未实测 Windows，未演示第二写者改运行库。该路径身份是协作式点时检查，不能抵御并发 rename/unlink、mount/硬链接别名或直接 SQLite 客户端。[数据库 owner 证据](docs/superpowers/evidence/database-owner-identity.md)

## 2026-12-06：恢复点（文档核对基线 `41c7729`）

- **done-limited** · 新授权下使用已安装的 headless Chromium 验证本地合成夹具：初次通过正式 E2E 单 worker 3/3，包括未解析 scope 的正确拒绝、有效 scope 的操作流与 CLI 单所有者；修复选中标签 hover 对比后单 worker 4/4。360/768/1024 实测页面未横溢，选中标签悬停文字对比由 1.14:1 提升至 5.08:1。结果仅限本地 Chromium，未测真实游戏、其他浏览器或全页面无障碍，历史 `not-run` 不回填。[本地浏览器验收](docs/superpowers/evidence/local-browser-acceptance.md) · [标签对比度回归](docs/superpowers/evidence/web-tab-contrast.md)。

- **done-limited** · Windows x64 RC2 仅限项目授权的内部测试，不公开分发；**RC1 禁用，不要运行或转发**。RC2 来自固定提交 `9d2df8f801d5bf02aa360294334a245f79723824`，不是当前 HEAD 构建；整包 71,139,360 字节，SHA-256 `7ce35d8a88a29817dcba1505c344cdee02da524aef09730229c8086c4e82c4c5`。本次只读复核整包哈希、8,203 个唯一条目及 CRC、提交中的 lock/launcher/CMD/README 与包内 native/309 个 dist 哈希。既有 [Linux 验证](packaging/windows-offline/rc2-verification.md)不等于 Windows 验收；真实 Windows 双击、SQLite 加载、Defender/组织策略与断网运行均未跑。见 [Windows 使用与来源说明](docs/user-testing/windows-offline.md)。
- **done-limited** · 聊天 `accepted ≠ 已送达`：正式 `chat`/`message` 工具链只认受信 adapter 提供的同 commandId、允许来源和有效观察序号；缺证落 ambiguous，不当作未派发，同一请求重开回放只派发一次。回环两次同文使用不同命令及递增观察帧；只证明合成回环/模拟 sink，不证明真实客户端或其他玩家收到。Demo 明确未测未知送达恢复。Node 22 单 worker 5 文件 66/66，含旧 trace 的未解析 scoped status 与独立 store 零计数前提修正；typecheck 通过。此处为聊天包的独立验证；当前整合结果见下方 doctor 记录。[聊天送达证据](docs/superpowers/evidence/chat-delivery-observation.md) · [维护性复盘与交接](docs/superpowers/evidence/maintainability-checkpoint.md)。

- **done-offline** · `doctor --db` 改为已有 SQLite 文件的只读诊断：不启动 Runtime、不获取所有者锁、不迁移或结算回执。数据库范围的 `0` 来自成功读取，`null` 表示未知；授权 HTTP 保留其余可用结果，异常、恢复 payload 和桥状态自由文本不再进入报告，既有配对不变。准备基线 `70a67e3`；整合起点 `7d56434` 加未提交 doctor 改动。最终 Node 22 应用/Web 类型检查与构建退出 0，doctor 19/19；全量离线单 worker 101 文件、920 通过、14 条 Windows 条件跳过。该结果不含浏览器 E2E 或视觉测试。[红绿证据、复现与整合结果](docs/superpowers/evidence/doctor-readonly-db.md)。

- **done-offline** · 新增[离线用户测试手册](docs/user-testing/offline.md)，并用[阶段 4 记录](docs/superpowers/evidence/stage4-sse.md)纠正历史审计的慢读空缺。Node 22.23.4 / ABI 127 实际 SQLite open/query/close 得到 `{ ok: 1 }`，应用 build 与 CLI/assembly 定向回归 24/24 通过；不是本提交全量回归，也未启动浏览器或游戏。
- **done-limited** · Web 执行总数与分页分离：已知零显示 `0`，未解析作用域、关闭或读取失败显示 `—`。回环 HTTP/SSE 与实际 App 输出验证新 boot 丢弃迟到的旧 HTTP 200/500/401、快照恢复读数且不解除已知配对/写门禁、命令失败不抹掉读数。Node 22.23.4 单 worker 定向 6 文件 29/29；应用与 Web 类型检查及构建退出 0。[证据与复现](docs/superpowers/evidence/web-executions-sse.md)。未启动浏览器，非全量验收；Windows RC1 禁用。

- **done-offline** · ControlService 在 unresolved stable scope 下不再伪造 `executions: 0`；正式 client-offline status 回归确认 `executions` 为 undefined（`7884816`）。这不证明 Web 指标卡显示 `—`。focused assembly-review + web-presentation 18/18，Node 22 typecheck 通过。
- **done-limited** · 在较早的验证基线 `5f2a9b4` 的 Node 22.23.4 环境重建 `better-sqlite3` ABI 后，重新完成 `npm run typecheck`、`npm run build`、`npm run test:web`（Web TypeScript + Vite 静态构建）以及全量单 worker 离线套件：96 个文件通过，882 passed，14 skipped，896 total；另有关键正式入口/采石/重开/SSE 回归 36/36 通过。未启动浏览器，因此 Web 视觉 E2E 仍 `not-run`。此前 ABI 127/137 不匹配导致的复核失败已修复为本地依赖环境问题，不是产品测试结论。工作树和 `origin/main` 已核对一致。
- **not-done** · 仍有明确离线/外部边界：候选超时 stale-age 尚无有效红测；workspace 目录 `readdir` 隔离、TOCTOU/openat 与生产 ToolRegistry 接线；跨进程 model-turn continuation、活动目标重启自主续跑、跨进程原子记点 CAS；真实 Java 客户端/26.3 observer、Windows helper、外部 provider 和浏览器验收。当前云环境只读探测显示 Java 未安装、DISPLAY/WAYLAND_DISPLAY 未设置、nvidia-smi 不可用；未启动或安装游戏/客户端，仍停在实机门槛前。

## 2026-12-06：受限 26.3 知识库子集

- **done-limited** · 基于固定 mcmeta commit、immutable URL 和 SHA-256 清单抓取并校验 30 个 JSON 样本（manifest 18 项 + 独立 recheck 补充 12 项），Node 22 下 importer 验证 `filesChecked=30, missing=0, mismatched=0, parseFailures=0`，生成 3344 条 partial facts 的 validated release（未写入默认 SQLite）。[使用说明](docs/knowledge/README.md)与可复现抓取脚本 `scripts/fetch-mcmeta-26.3-subset.mjs` 已记录来源和限制：这不是完整 26.3 知识库，不证明实时世界、碰撞、库存、工具耐久或采石可达性；缺少引用保持 unknown。

## 2026-12-06：P0 正式只读身体接线审查

- **done-offline** · [未知维度拒绝目标写入](tests/unit/assembly-review-regressions.test.ts)：`client-offline` 使用的裸 `unknown` 此前会在账号、世界均已知时被共享解析器认作有效维度，导致 ControlService 接受 `goal.set`。修复后 `dimension`/`dimensionId` 两个入口均报告缺少 dimensionId，不产生稳定记忆键；控制请求返回 `goal-scope-unresolved`，目标表没有该行。`fixture:unknown` 仍可用，未封禁其他身份字段同名值。此修复未重写旧库或改变直接 store API。Node 22.23.4 应用 typecheck、单 worker 身份/持久化/采石任务及重开 38/38 通过。

- **done-limited** · [正式 CLI serve 观察验收](tests/unit/p24-round4-cli.test.ts)：loopback relay 经 IPC 把候选帧接到 HTTP 状态，等待锚点→收到锚点→断连三个阶段已验证。仅候选诊断显示 synthetic 锚点的新鲜度和会话/观察/阶段世代；稳定身份仍 unresolved，断连后锚点和世代不再返回。可信 pose、inventory、cells、ui 各为 unknown/available:false，arm 被拒绝。Web 源码已有分项表，未验证浏览器渲染；此例不证明独立 CLI status 输出候选元数据，也未测试超时 stale 或重连后世代比较。Node 22.23.4 应用 typecheck/build、单 worker CLI 套件 9/9 通过；候选超时 stale-age 的独立回归尚未形成有效红测，仍 `not-done`。
- **blocked-external** · 正式 `client-offline` 仍是 fail-closed 诊断入口：候选 observer 只生成 `synthetic`、`controlEligible=false` 的投影；返回的 body position/inventory/snapshot/input 均不可用，`observationReady=false`，缺少经核实的 Java 26.3 协议/registry、完整 passive observer 帧和物理确认。本批禁止连接真实客户端/服务器、下载资产或执行真实输入，因此不能把 loopback-player、synthetic candidate 或 3D fixture 计作生产身体链。
- **done-limited** · 唯一动作入口离线审查通过：正式模型技能从 Router→Executor→ActionGateway→Skill→Motor/InputSink（或受控 legacy adapter）进入；效果写入与结算只经 gateway，stop/pause/quit 的 owner release 是明确控制例外。Direct skill/fixture API 和 simulated/native sink 不能证明真实客户端或 OS 输入，只能作为受限边界证据。
- **done-limited** · 新增隔离的 workspace read/search prototype：root realpath containment、单文件字节额度、取消检查、基础 audit；symlink 逃逸已用真实临时文件红灯后修复并由 5/5 focused tests、Node 22 typecheck 验证。network/shell/workspace-write 默认关闭；尚未接入 Router/Executor/ActionGateway，未实现写入、总预算、deadline、完整失败审计，因此生产 ToolRegistry 仍 `not-done`。
- **done-limited** · workspace prototype 增加可配置 maxScanFiles/maxScanBytes/maxDepth，并为 search 的取消/预算失败写入 reason audit；现已补齐单 entry stat/read 隔离、read/search 失败审计，且 oversized 文件会先计入总 scan files/bytes 再跳过内容读取；workspace focused 7/7、Node 22 typecheck 通过。目录 readdir failure 尚未形成有效红测，未改生产；仍是同步 I/O，未解决 symlink TOCTOU/openat/FD 校验，也未接入生产 ToolRegistry；因此生产工具仍 `not-done`。
- **done-limited** · KnowledgeService 对 query 结果加入 keyed in-memory cache，publish/activate 会清除缓存，返回值仍 structuredClone；knowledge-p19 10/10、Node 22 typecheck 通过。仅减少同进程重复 filter/sort/conflict/coverage 计算；SQLite release payload 仍会反序列化，尚未做持久索引或跨进程缓存。
- **done-limited** · Astra 发现并促成修复跨 SQLite service 激活后的 stale cache：cache key 现在包含当前 active release ID，非法 release 会先 validate 再清缓存；11/11 knowledge-p19 与 typecheck 通过。仍无跨进程 generation/TTL；新增可配置有界 FIFO cache（默认 128），NaN/Infinity 回退默认值、0/负数下限为 1；knowledge-p19 17/17 与 Node 22 typecheck 通过，queryStats 仅诊断用途。
- **done-limited** · [采石任务正例](tests/integration/quarry-task.test.ts)：仅 POST 一次 active `goal.set`，等 scheduler 自然唤醒 canonical ProviderSession；本地 transport 按工具反馈选择继续或停止，不发送第二个 `message`。同一 simulated-3d 身体挖去煤矿、库存变为 1，记下当前位置，确实离开至 (3,0,3) 后返回；恰有同一 goal 下三项成功 execution。关闭后用新 SQLite 只读连接核对地点、verified、simulated 来源和 evidenceRef，其他账号不可见。Node 22.23.4 单 worker quarry + server 11/11、应用 typecheck 通过。这是确定性决策夹具的单目标成功路径，不是实机或通用规划；活动目标在重启后的自主调度仍未由此例覆盖。
- **done-limited** · [采集后的运行时重开与 HTTP 重放](tests/integration/quarry-reopen.test.ts)：采集端记录一次挖掘且库存增加；等待模型下一次回复时有序关闭，采集效果仍是 confirmed，整个 message 的收据为 unknown/model-turn-incomplete。另一运行时打开同一 SQLite，连接和身体 epoch 改变但稳定 scope 不变；在 HTTP recover 前即能读取原收据，随后重发相同 requestId 和载荷得到相同 HTTP 状态与完整 JSON。第二个可采矿的模拟身体没有收到 dig，provider 调用数为 0。为隔离同 ID 重放使用 paused goal + 显式 message；不证明 active goal 自动续跑、跨进程模型恢复或崩溃接管。Node 22.23.4 单 worker quarry-reopen + quarry-task + server 16/16、应用 typecheck 通过。
- **done-limited** · [采集后断连](tests/integration/quarry-task.test.ts)：桥夹具的 sessionEpoch 改变，并显式通知 SessionSupervisor 失效；不是自动监听 relay 或模拟 BodyContext 世代变化。旧 `remember_place` 实际被调用，返回 `observation-unavailable`，未写地点。身体未再移动，库存保持 1；关闭后新只读 SQLite 连接只见原 confirmed effect，未见地点。此处没有新建运行时或执行 recover，不能证明重启不重派。Node 22.23.4 单 worker quarry + server 15/15、应用 typecheck 通过。
- **done-limited** · [执行中改目标](tests/integration/quarry-task.test.ts)：采集已确认，旧模型回包尚未返回时，用 HTTP `goal.set(expectedRevision=r)` 把同一目标改为暂停的新文本。收到 r+1 回执才放行旧 `remember_place` 提案。没有地点写入或后续移动；库存保留已采集的 1 件，重开 SQLite 后确认效果不变，目标为新版本、新文本。这验证的是该窗口未发生旧写入，不是抢占已经派发的动作，也未断言内部冲突错误码。Node 22.23.4 单 worker quarry + server 14/14、应用 typecheck 通过。
- **done-limited** · [记点授权竞态与作用域回归](tests/unit/remember-admission.test.ts)：3D `remember_place` 现在在写入前复核目标作用域/版本，并要求观测作用域与实际写入作用域相同。覆盖 goalId-only 在观测期间被修订、revision-only 拒绝、foreign memory scope 拒绝；无目标的 body-observed 和无 body 的未验证记点兼容保留。Node 22.23.4 typecheck、remember unit + quarry + integration-wiring 50/50 通过。仍是同进程最后读取与写入之间的非原子检查，不宣称跨进程 CAS。
- **done-limited** · [外部改图反例](tests/integration/quarry-task.test.ts)：确认身体离开采石点后，将锚点方块改为实心，再让同一决策按地点 ID 返回。返回 execution 为 `suspended`、模型收到 `ok:false`；身体仍在离开点，编辑之后未接收新的移动输入。新只读 SQLite 连接读出的地点与改图前完全相同：它仍是已验证的历史位置，不是当前可达性证明。Node 22.23.4 单 worker quarry + server 13/13、应用 typecheck 通过。
- **done-limited** · 同一入口的无拾取反例：模拟身体接收挖掘并把矿石改为空气，但库存保持 0；真实 gather 向模型返回 `partial/collection-not-observed`。本次 scheduler 决策只有一个 gather execution，无后续移动输入，未记点。自然关闭后，新 SQLite 只读连接仍见该 execution 的唯一 effect 为 `partial`，未见采石点。这不证明运行时重启后的调度行为。Node 22.23.4 单 worker quarry + server 12/12、应用 typecheck 通过。
- **done-limited** · 此前单步证据：正式 loopback HTTP `message` 已接通一个 simulated-3d `start_skill navigate_to` 正例：goal/runtime 经 `createControlServer`、ScriptedModelProvider、Router/Executor/ActionGateway 到独立 simulated body，8/8 server integration 与 11/11 knowledge-p19、Node 22 typecheck 通过；同时保留 plain/read-only no-dispatch 负例。该正例只证明离线入口接线和观测到位姿移动，不证明真实 Minecraft 物理；该 navigation skill fixture 不产生 durable effect rows，因此没有伪造 prepared/confirmed 断言。当时尚无 HTTP 多步正例；先补 HTTP simulated-3d remember-only 正例（真实 `remember_place` tool，不是 `start_skill`），断言 fresh body observation 写入 scoped memory；另有 gather 正例断言 world block 被挖空、独立 adapter inventory 增加、execution effect row 存在且到达 terminal/confirmed 状态。这些单步证据本身不代表完整任务链。另补 HTTP stale-body remember 拒写反例：过期 bodyEpoch 时 memory 不写、无成功 execution/effect；server integration 10/10、Node 22 typecheck 通过。
- [审查证据](docs/superpowers/evidence/astra-product-wiring-01dec52.md)与开发审查确认：`WorldState` 定义存在但没有正式实例接线；`model-context` 只能读取 attached BodyAdapter 或 bridge snapshot，不消费 CandidateObservation 的 synthetic projection。允许的离线验收仍是 fail-closed：缺 real body/fake body 均拒绝、gap/stale 不提升为 pose、CLI/Web/doctor 显示只读诊断；真实 observer→WorldState→observed-server adapter→model/CLI 链待外部前提。

## 2026-12-06：v8 作用域隔离与批量控制收口

- **done-limited** · Node 22.23.4 / ABI 127 下的最终冻结已通过独立复审：源码与 diff 指纹分别为 `6b77ae3d43b6ef2bf785e050c7b331c4d037397d3ae2d0127b59af80308f2740`、`1599de8a065df96aec473ca09aa029d6819719ccc1c84baf79d916558fe97cf1`；typecheck/build 退出 0；两个离线演示分别完成 autonomous（模拟位置 x=3）与 crash-recovery（ambiguous pending 1→1）；全量离线矩阵 92 文件、849 通过、14 平台跳过（863 总计），退出 0。[冻结证据](/tmp/fec-plan0.voJfnMtC/stage3-legacy-freeze3.log)
- 该状态仅覆盖离线/模拟身体、loopback、注入 sink 与 SQLite 迁移/恢复合同；不代表真实 Minecraft、网络服务、原生 OS 输入、真实 provider、跨进程模型对话续接或 14 个平台跳过项已验证。v8 的批量 stop/quit 先释放 owner、作用域/身体世代 fence、固定主键集合精确取消；foreign/missing/mixed effect 保留诊断但不进入正常 action gate。

## 2026-12-06：阶段 5 模型中断与动作恢复

- **done-limited** · 独立复审通过。正常停机后重开同一 SQLite 库，显式恢复和同 ID 回放不重派已确认的聊天动作；子进程非正常退出则保留围栏并拒绝接管。地点与作用域索引原子提交；内置运动区分派发前拒绝和已派发后丢失应答，不透明扩展端口保守报告可能派发。Node 22 类型检查、应用构建与 11 文件 123/123 定向回归记录见[阶段证据](docs/superpowers/evidence/stage5-model-recovery.md)。不代表全仓验收、实机输入或跨进程自动续模型对话。

## 2026-12-06：SSE 重启恢复

- **done-offline** · 两个 Runtime 先后打开同一 SQLite 库。旧游标分别遇到更低、相同、更高的新水位时，HTTP 明确要求重新同步；Web 接受新启动的低水位快照，忽略旧流迟到帧。真实回环 HTTP/Web 回归 54/54，CLI 手动断开再连接 2/2；Node 22 类型检查、应用及 Web 静态构建通过。独立复审通过。[证据与复现](docs/superpowers/evidence/stage4-sse.md)。
- **done-offline** · 阶段 4 SSE 离线验收已通过独立复审：真实 TCP 慢读后从实际游标 321 补收 322–364，快照后收到回放期间发布的 365；CLI 同 boot 手动复连补收一次。回放等待时校验作用域；慢读、停机及客户端中止均观测到物理 socket 关闭。最终定向矩阵 9 文件 62/62，应用与 Web 类型检查及构建退出 0。这不是全仓测试、浏览器 E2E 或公网负载验收。下文与此前审计快照为历史记录。

## 2026-12-05 接手：当前批次

- **not-done** · 起点 `def67e27f32681c6f8d393530733129358c30b55`，分支 `work/v03-takeover`；开工前仅两份接手计划未跟踪，无已跟踪文件修改。已读本批合同，不继承历史测试结论。开发与只读审查使用 GPT-6.2 Sol，分工串行验收。
- **not-done** · 阶段 0：Node 22.23.4 / npm 10.9.9 的首次 `npm run typecheck` 在 7.020 秒触发 CPU 压力保护（服务 cgroup 的 CPU some avg10 从 0.11% 升至 33.25%，上限 30%），监督器终止任务，子进程退出 -9。采样 RSS 峰值 462.24 MiB，无换页，任务进程组残留 0。无 TypeScript 诊断，不判通过或类型错误；本次构建与全量离线测试未运行，无用例计数。保护触发后已停组。只读核查未发现可委托的子 cgroup 或独立 CPU 带宽硬限额。下一次尝试仅在原资源预检通过后进行：保留单核、nice +10、单 worker 和监督器；用户随后更新上限：新启动任务按接手 Goal 的 CPU PSI 80% 与宿主/有限 cgroup 内存总使用 80% 停止线执行，已运行任务不热改，额外设置 `NODE_OPTIONS=--v8-pool-size=1 UV_THREADPOOL_SIZE=1` 减少内部竞争；任何保护再次触发即停，不将线程池设置视为 CPU 硬限额。当前远端无工作分支，`origin/main` 为 `f32adfa` 且是本地祖先，首推涉及已有本地 28 个提交；尚未提交或推送本批工作。

- **not-done** · 首推冻结：只读审查在拟上传历史中发现远端历史未见的非 noreply 提交邮箱，以及交接归档名称、摘要和相对路径（元数据，不是归档本体）。未上传，未改写历史；须单独确认披露范围。此项不阻止本机离线基线和开发。只读审查最终核对远端 4 个分支和 1 个标签，检查全部 266 个差集 blob（含 146 个不在当前快照中的历史版本）及提交消息，未发现真实凭据、私有原始样本或归档本体。另有 19 个提交使用远端未见的本地式提交身份，同列入首次发布确认范围。新增阶段文件和提交不在本次扫描内。

- **not-done** · 线程池限载后的第二次类型检查仍使用旧 30% 阈值：预检 CPU PSI 为 0.00%，7.526 秒时宿主/根 cgroup 达 31.00%，监督器终止任务，子进程退出 -9，任务组残留 0；未运行 build/test。该次停止后，开发代理才启动新 80% 规则下的串行基线；类型检查退出 0（17.678 秒，采样 RSS 峰值 650293248 B）、应用构建退出 0（15.116 秒，483893248 B），各自残留 0。`npm run test:offline -- --maxWorkers=1 --minWorkers=1` 退出 1：86 个文件中 84 通过、2 失败；797 个用例中 789 通过、2 失败、6 个 Windows 条件跳过。两项精确环境断言分别在 `tests/unit/p24-round3-cli-security.test.ts:310` 和 `tests/unit/v03-restored-truth-guards.test.ts:341`，唯一额外字段为白名单允许继承的 `NODE_OPTIONS=--v8-pool-size=1`。不改代码，仅去掉该变量，保留 `UV_THREADPOOL_SIZE=1` 和同一资源保护，单 worker 定向重跑上述两份文件为 38/38 通过。不是全量通过；全量及对照的最终残留进程均为 0。未运行浏览器、原生输入、真实游戏或付费 API。独立只读审查通过阶段 0 取证合同，未签全量通过。浏览器 E2E 及 360/768/1024 视觉验收 not-run。无 `NODE_OPTIONS` 的全量对照在 73.538 秒因宿主/根 cgroup I/O `full avg10` 达 10.34%（停止线 10%）被监督器终止，未生成最终汇总。中断前输出列出 28 文件、421 用例通过；其余未知，不与其他运行合并。前后 HEAD 均为 `def67e2`，残留 0。未重复运行，阶段 0 不作全绿提交；取证合同已经独立核验，可进入 JSONL 定向开发。

### 阶段 1：JSONL 匹配回包

- **done-limited** · `JsonlHelperTransport` 将正负回包、超时、中止、关闭和进程失败汇入同一个 waiter；只由该 waiter 删除登记、清理 timer/listener 并结算。纯 stdio Node 子进程夹具在旧实现实见匹配帧后才触发截止（12 通过、3 失败）；修复后 Node 22.23.4 的 typecheck、build 退出 0，单 worker 定向 6 文件 22/22 通过，各步任务进程残留 0。只读规格与质量审查通过。迟到帧验证限定为不同 requestId；进程 error/stdin error 路径经静态审查，未单独故障注入。不证明 Windows 原生运行或整套全绿。首推仍冻结。

### 阶段 2.3：资源上界与释放优先级（进行中）

- **not-done** · `JsonlHelperTransport` 已加入独立安全额度（默认 2）、普通/安全 pending 峰值、释放延迟和 stderr 不占请求额度的计量；普通满槽仍拒绝，安全通道有独立上界。typecheck/build 已通过。由于现有 JSONL synthetic fixture API 与新增场景尚未对齐，阶段 2.3 测试尚未落地，未跑红绿，不能验收或提交。Goal round 2 已恢复；当前 HEAD `db7d907`，工作树为阶段 2.3 的 driver、JSONL/driver 测试和 PROGRESS 未提交修改，继续适配 fixture 与定向红绿。资源争用串行验证已运行到全套回归：87 文件中 86 通过、1 失败；818 用例中 802 通过、2 失败、14 跳过。两项失败均在 `tests/unit/composite.test.ts`，旧 Fake helper 未提供 `released:true`，当前生产代码按释放证明合同返回 `release-unconfirmed`；不得合并为阶段通过，需修正 fixture 合同并定向回归。开发已按真实释放合同补 `released:true` 并定向资源/driver/composite 通过；生产全量尚未在这些修改后重跑，阶段仍待独立审查。

### 阶段 2.2：Node 释放证据与安全队列

- **done-limited** · `releaseOwnedInputs` 以 promise identity + epoch 双重围栏更新不确定状态；跨 epoch 迟到成功不能清当前代 latch。相同 epoch 合并、跨 epoch 不合并；`released:true` 才清不确定；普通动作在不确定时阻断，probe/getWindowState/release/shutdown 保留安全通道，普通槽位满时安全释放仍可入场。跨 epoch 红灯后 `windows-driver` 10/10，typecheck/build 通过，任务残留 0。待独立复审确认后提交。

- **not-done** · `WindowsHelperDriver` 现校验 `released:true` 才解除不确定，超时/缺失/迟到旧回执不能放行普通动作；同 epoch release 合并、跨 epoch 不合并，普通槽满仍允许 safety release。定向红灯后 `windows-driver.test.ts` 9/9、typecheck/build 通过，未提交，待独立只读审查。

### 阶段 2.1：原生世代与逐键释放

- **done-limited** · 修正后同身份同世代重绑不刷新租约、不清序号/去重；退役世代不能重绑，最多记住 1024 个退役值，满额拒绝新绑定而不驱逐旧值；旧世代或过期空 held 请求不能释放当前输入。专用紧急释放不依赖新鲜焦点。释放失败的键保留并单独重试，click 半失败不补发。Node 仅在新世代绑定获确认后重置序号。原生重绑/空集负例 3 红，Node 负例 1 红；修正后 Mono/C#5 编译、Node 22 typecheck、build、单 worker 定向四文件 28 通过、1 项 Windows 专用监控跳过，残留 0。原审查代理确认两项阻断均已解决。未证明 Windows PowerShell 5.1 实测，也未证明跨层缓存淘汰后可重用 command ID。后续 Node 释放证据和队列限额尚未验收。

初次审查记录（已由上项修正）：

- **not-done** · 本地检查点 `0675b7a`。Linux/Mono 私有环境已能编译并运行强制 dry-run 的同一 C# 核心。原样旧代码先遇到 CS0136；仅在旧版临时副本重命名冲突变量后，5 个行为场景复现；第一版修复同夹具 5/5 通过，类型检查、构建、定向测试 23 通过、1 Windows 条件跳过。独立审查仍拒绝放行：重复/迟到绑定可能清空水位复活非幂等动作，旧 generation 的空 held-set 可能释放当前输入，同时 Node driver 重绑也会重置本地序号。这些结果不是阶段通过。继续在同一工作树修正、复审；不运行真实输入。

### 反幻觉与假阳性记录

- **规则** · 新增阶段验收必须核对源码真实调用链、实际合同字段和版本；区分 fixture 回显、自证投影、跨层边界与独立世界证据。未 `await`、旧 dist、恒成功 fixture、错误 scope、臆造字段/不存在 API、多契约之间字段未逐层核对，均视为假阳性风险。每阶段持久化至少一个真实红灯、一个跨层边界、一个重启/迟到/取消或资源上界场景，并记录未覆盖项为 `not-done`/`done-limited`。

### 阶段 7：S01–S09 / FEC-01…61 最终审计

- **done-limited** · 审计文件 `docs/superpowers/evidence/final-audit.md` 已逐项核对 S01–S09 与 FEC-01…61，明确每项状态、证据和边界。S01/S04 为 done-offline；S02/S05/S06/S07/S08 为 done-limited；S03 为 blocked-external；S09 为 not-done。阶段 4 SSE slow-writer/resync、阶段 5 跨进程 model-turn durable continuation 仍未覆盖；不宣称完整 v0.3。

- **not-done** · 阶段 6 已提交 `0a810ad`（done-limited）。接下来逐项核对 handoff 的 S01–S09 与 FEC-01…61：区分 done-offline/done-limited/blocked-external/not-done，持久化每项证据与缺口；不得由测试数量推导全批完成。阶段 4/5 仍分别有 SSE slow-writer/resync 与跨进程 model-turn durable continuation 缺口。

### 阶段 6：独立世界证据与纵向链（进行中）

- **done-limited（待独立复审）** · P09 初始红灯定位为无 resolved scope 前提：独立 body pose `(2,0,3)`/adapter accepted>0，但 raw context 无 accountId，execution scope_key 为 NULL，scoped control read 有意返回空；不是持久化丢失。最小修正仅让该测试使用 resolved context，并保留 execution assertion；P09 27/27，完整 Stage6 matrix 通过，typecheck/build 通过，残留 0。证据见 `docs/superpowers/evidence/stage6-world-evidence.md`。限制：offline 独立 fixture/注入 sink，无真实 Minecraft/OS input/browser。

- **not-done** · 阶段 4 SSE 仍 `not-done`：file-backed restart/durable replay/volatile separation/ring gap/scope probes valid pass，但 HTTP slow-writer/resync 独立字节观察未覆盖。阶段 5 模型恢复仍 `not-done`：真实 ProviderSession→provider→ledger→SQLite focused matrix 通过，但跨轮 provider failure、跨进程 model-turn durable continuation、完整 old revision/goal matrix及外部 provider均未覆盖。现有取消/重开/receipt replay、HTTP fresh/stale remember 拒写已验证；同进程 HTTP goal 触发的采集、记点、离开及返回已有受限正例（见顶部）；不代表跨进程模型恢复。证据见 `docs/superpowers/evidence/stage4-sse.md`、`stage5-model-recovery.md`。
- **done-limited** · 最终 Node 22 离线回归：应用 `build`、Web `build:web` 通过；全量单 worker `npm run test:offline -- --maxWorkers=1 --minWorkers=1` 通过（93 files，861 passed，14 skipped，875 total，138.52s）。跳过项属于 Windows helper/真实外部环境边界，未将其升级为生产验证。

### 阶段 5：模型轮次恢复（进行中）

- **not-done** · 已核对真实 `ProviderSession → ModelProvider.complete → ToolExecutionLedger → SQLite receipt/effect` 调用链。现有真实测试覆盖同命令重放不重复、同 ID 参数冲突、effect revision/legal transition、pending receipt recovery；未伪造新增红灯。仍需聚焦 provider dispatch failure 跨轮次、restart 时 model-turn 持久化（当前 ledger 为进程内）、old revision 不覆盖。证据见 `docs/superpowers/evidence/stage5-model-recovery.md`。

### 阶段 4：SSE 游标跨重启（进行中）

- **not-done** · 阶段 3.2 已提交 `4282aec`（done-limited）。已核对真实 EventHub/store/HTTP SSE 调用链；独立 file-backed durable replay、bootEpoch、ring low-water/gap、scope filtering 探针通过，未发现产品红灯。有效剩余缺口是 HTTP slow-writer/resync 的独立字节级观察：当前 fetch/readers 没有 deterministic 慢 writable socket；不能把旧 import 错误或同一投影自证当红灯。证据见 `docs/superpowers/evidence/stage4-sse.md`，阶段仍 not-done。

### 阶段 3.2：重开与 interlock

- **done-limited** · 使用真实 `createExecutionRuntime`/`runtime-shutdown` 入口验证：A 处于 `closing` 时 B 被 `runtime-control-owned` 拒绝；`uncertain` 释放锁后 B 被 `runtime-control-interlock-unclean` 拒绝；`clean` 后可接管；shutdown/readonly 调用链通过。证据见 `docs/superpowers/evidence/stage3-interlock.md`。单 worker 定向通过，typecheck/build 通过，RSS 峰值 452042752 B，残留 0。限制：仅离线 SQLite 与注入 bridge shutdown；未覆盖真实 child/helper、Minecraft、OS input、浏览器。

- **not-done** · 新增的 v4 文件重开/readonly mtime-schema 用例在当前实现退出 0，未形成有效红灯；不能把既有 SQLiteStore 的 v7 初始化或 readonly/query_only 视为完整 interlock 验收。源码已有 `runtime_control_interlock` 表/读写和 `RuntimeOwnershipLock`，但当前阶段尚未证明异常关闭、旧 PID/helper 未释放时只读诊断且拒绝接管，也未证明同一文件真实关闭后重开与 readonly schema/mtime 不变。源码复核已发现 `src/execution/factory.ts` 实际接线 ownership.acquire、非 clean interlock 拒绝、closing/uncertain/clean 写入和 pending receipt 恢复；此前只读证据摘要漏查该调用链。根据反假阳性规则，下一步必须用真实 Runtime factory 入口取证，不新增臆造 API。

### 阶段 3.1：Persistence scope 隔离

- **done-limited（待独立复审）** · 离线 SQLite 红灯复现 unresolved `scope_key IS NULL` 泄漏；修正 scoped execution read 为精确 `WHERE scope_key=?`，排除 foreign/unresolved，并验证 v7 两次启动稳定。定向 persistence 12/12，typecheck/build 通过，残留 0。持久化证据见 `docs/superpowers/evidence/stage3-persistence-scope.md`；仅 synthetic SQLite，legacy 全迁移矩阵和真实环境未覆盖。

## 2026-11-24 装配链审查与修复

- **done-offline** · 事件分页按 SQLite 历史和内存尾部的实际顺序前进。SSE 以扫描游标判断回放是否完整，其他世界的记录仍隐藏。缺口提示保留原游标，由成功发出的快照承担重同步。SQLite 拒绝写入的事件不会占用已发表序号。
- **done-offline** · 自主规划正在处理自己的工具结果时，执行与效果事件不再立即触发同一个目标的下一轮。控制台目标指令验证归属，模型轮次锁定当前目标 revision。重复动作从 SQLite 查找确认回执，跨目标或 revision 的提案复用会发生冲突。
- **done-offline** · 模型首轮失败会恢复原有对话。写工具已经运行而后续模型请求失败时，控制面记录 `model-turn-incomplete`，重放同一命令 ID 不再次派发。效果状态仍按独立账本查询。SQLite 重启修复会清除中断命令的旧回执正文，审计事件写入失败不改写已经提交的命令结果。
- **done-offline** · 暂停等待执行器和模型轮次结算。退出等托管组件清理后才确认持久化结果，输入释放证据为否定时保留不确定。Windows 队列入队时绑定控制世代，旧命令无法借重授权派发。仅转身更新朝向，坐标按原采样时间继续过期。
- **done-limited** · 候选观察器的旧会话遇到缺口后可接收同一观察器世代的新会话，旧会话仍封闭。此接线继续只用于候选诊断。
- **not-done** · 进程重启后的非持久 SSE 游标、跨进程显式恢复一轮模型决策、独立回环世界证据和生产 26.3 身体装配仍待完成。退出持久回执记录托管组件清理，进程当次响应另报告最终存储关闭与锁释放结果。

Node 22.23.5 下类型检查、应用构建和 Web 静态检查与构建通过。全量离线回归 86 个文件，791 项通过，6 项 Windows 条件用例未运行。六个离线 demo 通过，`client-offline` doctor 报告 `degraded`。真实游戏、原生桌面输入、浏览器和付费 API 未运行。

## 2026-11-24 原版客户端只读入口及控制边界

- **done-limited** · `serve --profile client-offline` 装配同一个 Runtime、配对控制台和受监督的本地 relay。默认无上游。显式候选开关经有序的子进程 IPC 将 26.3 规范事件送入隔离投影。`arm`、`disarm` 与 `doctor` 报告同一准入证据。候选坐标不进入技能、记忆或公开世界状态。生产候选 worker 和 relay 两处都丢弃聊天文本。
- **done-limited** · 候选协议按固定 schema 解析维度类型配置、进入世界、死亡和复活。区块保留有界邻列缓存，随客户端反馈更新活动碰撞体积。按会话、配置与观察器世代丢弃旧观测。方块实体仅验证并越过 NBT 边界，物品组件及正式三维世界映射仍受限。
- **done-offline** · Motor 步行和转向共用 Windows driver 脉冲映射。发出前核对窗口、观测修订、控制世代和时限。回执不确认游戏动作。共享入口由假 helper 回归验证，同时覆盖掉线释放、恢复与 SQLite 重启后重规划已保存目标。
- **done-offline** · JSONL helper 关闭确认子进程实际退出。`serve` 发现停机结算不确定时返回失败。重新获取 30 个固定知识样本并验证原始字节，临时 SQLite 两次发布相同 ID 和 3,344 条事实。
- **done-offline** · 对已装配的会话适配器，连接与首次可信观测共享 15 秒期限，关闭适配器有 2 秒期限。首连失败可进入受限诊断并按退避恢复，暂停时不发起自动重连。位姿超时即过期，短暂网络沉默后仅接受同会话连续、有界的反馈，序号缺口或长时间沉默仍须新锚点。超时但仍在运行的适配器和模型请求继续占用各自的并发槽。认证观察过期后不派发凭据。
- **blocked-external** · `client-offline` 的 Windows helper 诊断装配验证脚本及 C# 原始字节并强制 dry-run。Linux 未启动原生 helper，新增的真实 PowerShell 5.1 进程验收需在 Windows 运行。
- **not-done** · 经核实的 26.3 生产 bundle、真实身体与输入校准接线、真实 AuthMe/聊天/采集和复活或重连 UI 仍欠，候选结果不允许晋升。持久围栏继续拒绝接管，缺少旧资源退出及输入释放证据的自动或手工清理流程仍未交付。浏览器、真实游戏、原生输入和付费 API 未运行。

Node 22.23.5 下最终类型检查、应用构建、Web 静态检查与构建通过。全量离线回归 85 个文件，778 项通过，6 项 Windows 原生条件用例未运行。最终故障专项 38 项通过。独立集成、耐久、诊断命令通过，随后追加的卡顿与恢复用例已纳入最终全量回归。6 个离线 demo 通过，候选 PLAY 回放解码 3 条，`doctor --profile client-offline` 报告 `degraded`、身体缺证据、未授权输入。GitHub `main` 仍为 `f32adfa`，该提交的 [Actions](https://github.com/THEWOLFWALKER/FurEverCraft/actions/runs/44912008853) 在类型检查失败。本地候选尚未推送或经过 GitHub CI。

## 2026-11-24 离线交付验收与生产差距

- **done-offline** · 回环玩家通过正式 `serve` 入口验证移动、普通聊天、注册后重连登录和采集。聊天等下行回显。采集走现有动作账本，等待方块清空、库存增加和采集回执。鉴权命令内容不从观察器发表，普通聊天工具拒绝 slash 命令。
- **done-offline** · Runtime 支持可选的有限退避重连。失去观测时取消旧计划并释放输入。重连前等在途执行结算，获取当前世代观测后对账并重新规划原目标。生产输入授权仍单独管理。
- **done-limited** · 26.3 候选区块使用显式维度布局、长度校验和有界局部碰撞列。回环基线实际来自 `map_chunk`，后续更新、卸载及无物品组件的库存槽独立验证。带方块实体的区块、完整物品组件、复杂聊天 NBT 和生产注册表均保持未启用。
- **done-limited** · Runtime 装配可同时指定已登记的 bundle 和精确版本。两种合成布局通过同一运行时接口解码，错配的协议或数据版本被拒绝。发布目标仍为 Java 26.3。
- **done-offline** · 异步控制资源持久化停机围栏。旧进程锁退休后，active/closing/uncertain 仍拒绝接管。窗口释放待确认或缺显式回执时拒绝重新授权。CLI 只读状态可以查看围栏。
- **done-limited** · 实际检验并导入 30 份固定 26.3 知识文件，包括补齐的 12 个引用，样本内必需引用闭合。临时库重复发布同一 release，共 3,344 条事实。原始数据文件未提交。覆盖边界以导入报告为准。[哈希清单](docs/research/26.3-evidence-recheck-2026-11-24.json)

Node 22.23.5 类型检查、应用构建和 Web 检查通过。最终全量离线回归覆盖 84 个文件，766 项通过，5 项 Windows 原生条件用例未运行。正式 `serve` 入口的 7 项 CLI 回归通过。`test:v:offline` 的 78 项集成、2 项耐久与 15 项诊断测试通过。离线演示通过 6 个场景。候选 PLAY 回放解码 3 条合成报文。`doctor --profile simulated-3d` 如实报告 `degraded`，三维模拟身体可用，外部能力关闭。

生产 v0.3 仍为 **not-done**。正式 relay 出站仍默认元数据通道，`client-offline` 的已验证身体和 Windows helper 装配、完整注册表和区块基线、真实会话连续位姿、真实 AuthMe 提示及普通玩家协议状态尚未交付。**blocked-external** 的验证包括真实 26.3 字节与动作校准、原生 Windows dry-run、浏览器流程和付费 API。当前授权下只运行离线夹具，不以这些结果升级生产门禁。

## 2026-11-24 26.3 候选协议回环玩家

- **done-limited** · 观察 worker 有显式候选回放入口。跟踪 26.3 夹具握手、空属性登录、登录压缩和配置完成，识别重新配置，分别维护上下行序号和 PLAY 世代。丢失 framing 后停止投影。内部通道只传规范事件与会话元数据，握手、登录及原始报文不会送入控制 API。
- **done-offline** · 正式 `serve --loopback-player` 启动原始 TCP relay、本地测试双端、观察 worker 和共享 Runtime。Motor 经现有 Windows driver 把动作交给 FakeHelperTransport。假客户端根据收到的键鼠动作移动并通过 TCP 报告连续位姿。锚点与客户端反馈在状态中标明来源。通过本地 HTTP 下达导航并核对最终位姿和执行结果。
- **done-offline** · 离线故障场景会在输入派发后断开连接，撤销控制、释放假输入并结算旧执行。`recover` 获取新观测，保留已保存目标，由调度器产生新的导航执行。合成输入授权仅在本地夹具内开启。
- **done-limited** · 夹具碰撞基线来自固定区段方块更新与显式几何映射。现有投影继续按版本、会话和注册表世代隔离候选证据。

Node 22.23.5 下类型检查、应用构建、前端类型检查与静态构建通过。全量离线套件 84 个文件、760 项通过，5 项 Windows 条件测试未运行。最后移除夹具对平面聊天的能力声明后，重跑了正式 `serve` 入口的断线恢复测试。另从已构建的 `attach` CLI 发送导航指令，执行成功并报告新鲜的客户端反馈位姿。

生产仍为 **not-done**。正式 relay 服务的候选通道保持关闭。完整 26.3 区块和注册表、真实会话的连续位姿、Windows 校准与 `client-offline` 真实身体装配未完成。普通聊天、采集及 AuthMe 流程尚未接入此回环场景。未启动真实客户端、连接 Minecraft 服务器、运行 SendInput、启动浏览器或调用付费模型。

## 2026-11-22 26.3 候选 PLAY 与离线身体接线

- **done-limited** · 基于复算 SHA-256 的固定候选 schema，解码自身绝对/相对修正、位置确认、客户端移动、单方块/区段更新、区块卸载及重新配置。新版子集保持显式离线选用，默认生产 bundle 继续拒绝 26.3 解码和控制。区段记录的位布局与长记录处理已用独立源码和字节夹具核对。
- **done-limited** · 已拆帧 PLAY 数据可以经过版本适配器进入现有三维身体合同，再由工具和 HTTP 控制面读取。压缩假设、丢帧、过期位姿、错误确认、相对修正及客户端自行上报位置均不能晋升为当前服务端位姿。未知方块保持未知，区块卸载和未解析的完整区块会移除缓存。首个锚点仍需匹配的绝对位置修正和确认。
- **done-offline** · `bridge --mode play-replay` 回放仓库内 JSON 字节夹具，CLI 输出标明 synthetic，保持网络和输入关闭。合成身体不能开启 Runtime 输入或生成已验证地点。
- **done-offline** · Windows helper driver 将绑定回执与窗口可输入证据分开。PID/HWND 缺失、查询失败或换绑后不会沿用旧焦点。验证通过注入 transport。

Node 22.23.5 下类型检查、应用构建、网页类型检查与构建通过。全量离线回归 83 个文件通过，757 个用例通过，5 个 Windows 条件用例未运行。协议、投影和 Windows driver 等定向回归 66 项通过。构建后的 CLI 实际回放三个样本包，三维锚点为 `(-0.5, 64, -1.5)`，地面支撑为 unknown。

生产仍为 **not-done**。Relay sidecar 当前仍输出帧元数据，尚未向生产投影交付经确认的 PLAY 帧和注册表基线。完整区块、连续身体位置、默认 `client-offline` 真实身体装配及实际 Windows 输入校准继续待办。无真实游戏、Windows 桌面或付费模型调用。本轮来源和范围见 [候选协议复核](docs/research/agent-runtime-context-compat-2026-11-22.md#263-play-只读接线复核)。

## 2026-11-22 离线运行接线与契约一致性

- `serve` 通过统一的 `Runtime.start()` 启动。装配支持依次启动桥、观察同一身体、恢复持久会话，已有 CLI/Web 仍走同一个控制服务。指定生命周期适配器时，启动和重连必须通过当前身体观测验证。
- 观察 gap 和桥故障撤销旧计划及在途模型轮次。客户端重新连通后要提供新身份世代和无缺口的当前观测，之后才执行持久化恢复。恢复不自动重新授权输入，也不重放旧工具调用。
- Motor、工具、模型上下文、空间记忆和控制面共用包括账号、世界、维度、连接与身体世代的身份比较。控制面在一次状态读取中使用同一个三维样本。旧世代样本不得成为当前位置或记忆写入的证据。
- 本地集成从交互 CLI 和回环 HTTP 发出指令，经脚本模型、技能、执行器和 Motor 驱动独立三维模拟身体，同时检查控制状态和执行回执。故障场景验证晚到模型结果、旧世代重连、缺口重连和重新授权流程。

Node 22.23.5 下全量离线回归 82 个文件通过，747 个用例通过，5 个 Windows 条件用例未运行。最终接线收尾后重跑类型检查、应用构建及接线/doctor/前端展示定向回归，38 个用例通过。网页类型与静态构建通过，6 个离线 demo 通过，`simulated-3d` doctor 报告 degraded。

生产链仍为 **not-done**。26.3 PLAY 解码、协议领域投影到三维身体、默认 `client-offline` 的真实身体装配以及 Windows 动作校准仍待完成。以上接线使用模拟身体和注入式会话适配器。本轮未启动游戏、连接 Minecraft 服务器、执行实际桌面输入或调用付费模型。

## 2026-11-22 观察链复核、动作结算与离线知识入口

- **done-offline** · Round 5 通过当前 relay 和 observer worker 合同验证。回环 TCP 字节透传、并发连接缓冲、重连偏移、全局和单连接额度、ACK 超时及恢复都有回归。断帧或丢失额度时停止解读受影响 TCP 会话。更换 worker 后只从新连接恢复观察，旧窗口没有重新锚定证据。
- **done-offline** · Node IPC 只交付一次。应用发送队列由 native callback 驱动，丢失消息后发出 gap 并锁住控制准入。队列清空后仍要求接线方基于新完整观测确认当前丢失 revision，之后操作者可显式授权。静默 relay 的心跳超时会撤权。其退出未证实时拒绝启动新 relay，停机也保留不确定结果。
- **done-offline** · 计划世代失效会取消在途 AgentLoop，晚到工具响应不能派发。运动执行重读当前控制世代、身体世代与目标 revision。三维技能的前置观察、查询和单次 dig 有截止时间；停止信号传递到支持取消的 adapter。
- **done-offline** · 耐久写入由显式动作边界持久化，进度记录与派发分开。二维和三维 gather 按每次挖掘登记坐标和证据。未完成的后续挖掘不会改写先前已确认的记录。SQLite 屏障失败时不调用身体，派发后的不确定结算保留 ambiguous，执行终态在效果确认写入后才可成功。
- **done-limited** · `knowledge:import` 支持本地校验及显式发布到现有 SQLite。使用 26.3/777/5023 核对目标，检测路径逃逸和清单/recheck 哈希冲突，同一来源重复发布保留不可变记录。已通过离线夹具验证校验、发布、复用、锁冲突和失败保留激活版本，真实的 18 份样本导入未执行。

源码提交 `4b6b8e7` 在 Node 22.23.5 通过 `typecheck`、应用构建、网页类型检查与静态构建。全量离线回归 82 个测试文件通过、744 个用例通过、5 个 Windows 条件用例未运行。六个离线 demo 通过，simulated doctor 如实报告 degraded，本地 bridge 回环验证原始字节相等。

本轮状态按 [S01–S09 交接表](docs/design/v0.3-implementation-handoff.md) 记录。Node IPC 返回值、回调和自然退场合同已核对 [Node 22.23.5 child_process 文档](https://github.com/nodejs/node/blob/v22.23.5/doc/api/child_process.md#subprocesssendmessage-sendhandle-options-callback) 与 [process 文档](https://github.com/nodejs/node/blob/v22.23.5/doc/api/process.md#processdisconnect)。

v0.3 整体仍为 **not-done**。持久停机 interlock、真实身体接入及 production PLAY 投影仍有工程缺口。真实 26.3 字节和注册表、Windows 原生/CI、真实模型 API 和浏览器验收没有本轮运行证据。

## 2026-11-22 模型会话、协议核验与控制入口

- **done-offline** · 模型上下文在每次请求前重读当前目标和 revision、当前身体世代、观察来源与新鲜度、可用技能和少量地点引用。同一身体身份下共享规范历史，切换身份清空历史，旧响应在执行工具前重新校验目标 revision 和身体世代。
- **done-offline** · compact 按完整工具调用和结果组淘汰历史，优先保留最新请求与最近完整组，预算覆盖上下文及工具定义。预算采用 UTF-8 字节近似，旧事实按需重新查工具；语义摘要、跨进程恢复模型 transcript 和模型级精确 token 计量仍属 **not-done**。
- **done-offline** · OpenAI Chat Completions 与 Anthropic Messages 的工具历史、流式结束条件及用量格式按官方示例验证。HTTP 请求重试受队列、全程截止时间和滚动预算约束，遵守 Retry-After，处理已核对的瞬时 fetch 错误。取消不会重派发游戏动作。真实模型网络、真实模型质量验证为 **blocked-external**。
- **done-limited** · 版本化 registry 分别检查协议、知识数据、几何和输入能力。Java 26.3 固定为 777 / 5023。经固定候选文件验证的登录压缩、登录确认、配置结束字节子集仅供离线选用；默认生产 bundle 继续禁用 26.3 解码和控制。观察器以明确的未压缩假设报告低可信帧元数据，framing 失去连续性时双向停读，worker 信用额度和 ACK 进度期限有离线验证。公开 npm 依赖仍缺 26.3，生产 PLAY 投影和真实字节及注册表数据待验证。
- **done-offline** · 恢复 CLI 只读 `status`、事件读取和单所有者目标修订。Serve 按显式供应商、模型 ID 和网络开关装配。Bridge 分开配置目标与回环地址。HTTP 与 SSE 共用作用域内效果分页，SSE 终止 gap 保留可回放游标。网页构建已验证，浏览器流程未运行。

接口、SDK 示例、上游提交及 SHA-256 存在 [本轮核验记录](docs/research/agent-runtime-context-compat-2026-11-22.md)。源码保存在本地分支 `work/v03-takeover`，使用 Node 22.23.5。定向 158 项通过，另有 framing 与 observer 56 项专项通过，两组有重合。应用构建、网页类型检查与构建、六个离线 demo、simulated doctor 及两个本地桥接回环命令通过。Doctor 如实报告 degraded。Windows CI、真实客户端、真实服务器、真实输入和截图、付费模型 API 以及浏览器未验证。

v0.3 整体仍为 **not-done**。源码提交 `d7f1bc6` 全量离线测试为 724 通过、9 失败、5 个 Windows 条件用例跳过。9 个失败均在 `tests/unit/p24-round5-observer.test.ts`，涉及旧 relay observer supervisor 接口、服务 IPC 发送合同、重同步和恢复回执。包含测试的全仓类型检查也在此文件失败。其余未完成发布项仍按 S01–S09 追踪，包括动作网关故障覆盖、生产 26.3 PLAY 投影和实际身体控制。前期结果保留在下文。

## 2026-11-22 接手状态

当前可恢复的起点是远端备份 `f32adfa190083fe0aa8e2b96bd4a2e1e9a798608`，其父提交为 `11173a5`。本地修复分支为 `work/v03-takeover`。此前 A–I 交接树 `8acd092` 不在当前工作区或公开仓库历史中，原临时下载返回 HTTP 404，未收到 J 回交。若获得原交接包，按 Git 对照合流。下面原报告只作历史记录。

在 Node 22.23.5 安装锁定依赖并核实 SQLite 可加载。恢复了版本标识、已安装数据校验和 manifest 验证接口。恢复只记录世界目标是否满足，无法归因的放置保持 ambiguous。模型工具、重复提案和恢复流程按身体范围隔离。技能准入拒绝未注册的输入动作，平面适配器不再宣告探索能力。控制面报告运行轮廓和服务器标识，诊断使用范围内计数和有界效果读取。控制回执以独立主键保存，客户端请求 ID 在不同世界范围可安全复用。记忆和知识读取随身体范围更新。

定向检查覆盖 88 个不同用例，其中两次测试命令的恢复套件重合。检查涉及版本门禁、效果恢复、技能准入、记忆和知识、控制范围、回执、事件与诊断。应用构建和网页静态构建通过。

整体仍为 **not-done**。含旧测试的类型检查仍报缺失接口与返回合同冲突，集中在 CLI、安全配置、observer、Provider 和控制数据。首轮全量回归暴露多处备份回归，不能继承旧离线通过结果。生产 26.3 被动解码、客户端身体和真实认证链仍缺验证依据。按本仓库约束继续离线验收，Windows 实际输入、真实游戏、付费 API 和浏览器行为未验证。

## 历史进度

## 基线

- 公有远端 main：`17cdf063cd8b97af8d7a8d7094116870e11fdd1e`。
- 源码核心增量本地提交：`8093b4d`（feat: establish versioned compatibility and safe runtime shutdown foundations）。
- v0.2 基线：`11173a5`（tag `v0.2-p24-closeout-11173a5`）。本工作区后续提交只整理入口/历史/研究。

## 本次实际实现（预实现）

- framing 正确区分线上 Packet Length 与解压 Data Length，修错误测试夹具，补独立 literal/split/预算回归。
- 四类版本 port、manifest v2、原始 hash 验证、显式 registry、依赖图与完整消费 decode 边界；两个不同 synthetic 协议布局输出统一事件。RuntimeFactory 选择 bundle，真实 26.3 仍 candidate 无 decoder。
- ControlAuthority 接 BridgeService：缺可信 readiness 不 arm；Observer 失败、IPC 丢控制信息撤准入；释放和 stop 期限/失败如实反馈。
- Runtime.close 共享 Promise，关闭准入并等待执行和 body/bridge 清理，失败/超时保留 owner 与 DB；ControlService/CLI 关闭链等待结果。尚无持久 interlock 与重试关闭恢复。
- 蓝白工具型网页：清晰标题与信息层级、字段证据折叠、未知数据不填 0、运行/未知/禁用色、键盘选择、停止确认、焦点/触控/窄屏/reduced-motion。
- 18 个 mcmeta 原始文件重新获取并校验 hash 一致，非全量导入，结果见 `docs/research/26.3-evidence-recheck-2026-10-24.json`。

## 实际验证（预实现，历史）

Node v22.23.4，npm 11.9.0；默认系统 Node24 未作为本次运行时。

- typecheck、build、build:web、test:web 通过。
- 完整离线回归：50 文件/442 用例通过；随后新增前端 presentation 套件 3 用例独立通过。没有把两次执行谎称一次 445 全量运行。
- demo:offline 六场景通过；doctor --profile simulated 正常且标 simulated。
- 网页正文/次要文字/主按钮等六组文字颜色计算对比度均 >=4.5:1；不代表所有浏览器渲染已验。
- E2E 初次尝试因浏览器可执行文件缺失未启动；用户要求不再运行/安装浏览器，当前 `not-run`。实际 360/768/1024 布局和视觉未验。未采集截图或运行真实输入。
- 旧 17cdf06 在当前容器复现 relay-grandchild-exit 超时；容器 PID1 不回收已退出 zombie，kill(pid,0) 会继续成功。测试改为验证进程不再执行 + 端口拒绝连接，并等待实际 running 后 echo；修复后该场景通过，没有放宽为仅检查状态字符串。
- 源码 Git diff 空白检查通过。仅离线 fixture，不是 26.3 实际协议/物理/Windows/API 兼容证据。

## 下一批必须完成

按 `docs/design/v0.3-implementation-handoff.md` 的 S01–S09 和 61 行表实施。预实现只能视作起点，不直接把 S01/S02/S07 整组划 done。ActionGateway/EffectCoordinator、DB5–7、动态 scope/time、helper watchdog、真实 26.3 codec/projectors、data importer、Motor 实际身体和部分 provider/SSE 问题仍待处理。P24 不宣称完成。

## 历史说明

原 v0.2 根 GOAL/NEXT_BATCH/REVIEW/CLAUDE 等在 `docs/history/v0.2-root/`（另有更早快照 `docs/history/pre-v0.3-root/`），旧 v0.2 设计在 `docs/history/v0.2-design/`。仅作证据，不执行其中要求。完整迁移范围已确定，不需重新问用户技术路线。

---

## 本批（v0.2 → v0.3 整合）

### 整合事实

- v0.3 源码已合入 `main`，叠在提交 `11173a5`（tag `v0.2-p24-closeout-11173a5`）之上。
- 旧 v0.2 根指令文档已归档到 `docs/history/v0.2-root/`（`git mv`，历史保留）；`PROGRESS.md` 也随之移动，本文件是新的唯一当前状态文件。
- 根入口 `AGENTS.md` / `CLAUDE.md` / `GOAL.md` / `README.md` 已切换为 v0.3 统一入口。

### 保真审计（preservation audit）

v0.3 工作区在迁移中**丢失了 17 条 v0.2 守卫不变量**，正在逐条恢复并补回归测试：

1. pairing code 128-bit + 非 TTY 安全（无显式 code 不静默启动）。
2. pairing/session id 脱敏。
3. control 读视图 stable-scope 过滤 + places 分页。
4. projection scope fencing + resync 防重放。
5. WorldState superseded-epoch + account-scoped 合并 + 有界 seenEpochs。
6. observer 压缩默认 `unknown`。
7. 全局 observer gap 同时 park 两个方向。
8. stopped 方向抑制迟到的 worker 事件。
9. manifest 派生 `skillRequiresInput`，未知 skill fail-closed。
10. `explore_area` 不在 legacy 2D 广告 + `start_skill` 返回 `skill-unavailable`。
11. adapter-manifest 内容校验（roles、provenance-hash、data identity、path containment、expected target、全 unsupported 矩阵）。
12. relay/service hello 能力声明真实性。
13. service `capabilities` 回复真实性。
14. `runDemo` observed-derivation + ownership lock。
15. CLI 子进程最小环境。

（以上为审计清单要点；每条以带回归测试的恢复实现为准。）

### v0.3 工作区自身测试未通过（初始）

v0.3 工作区**未通过它自己的套件**：初始 10 个失败测试分布在 5 个文件（`integration-wiring` 5、`adapter-manifest` 1、`s03-gitattributes-manifest` 2、`s07-geometry-compat` 1、`bridge-service-child` 1）；其中一个成因是提交进仓库的陈旧候选 manifest，另一个是测试中把 v1 草案当 v2 schema 误用。

**当前树实测（2026-10-25）**，命令：

```bash
npx vitest run --config vitest.config.ts \
  --exclude '**/p24-round*' --exclude '**/synthetic-observation-chain*' \
  --maxWorkers=1 --minWorkers=1
```

实际结果：**Test Files 10 failed | 56 passed (66)；Tests 18 failed | 517 passed | 5 skipped (540)**。

失败文件/用例（实测，非估计）：

- `tests/integration/bridge-service-child.test.ts` — 1（P09 forks service/relay/observe/shutdown）。
- `tests/integration/cli-attach.test.ts` — 1（P14 attach CLI 区分 quit 与 shutdown）。
- `tests/integration/integration-wiring.test.ts` — 4（knowledge tools release/bounds/unknown；3D tool→executor→skill→Motor→sink；legacy navigation port 的 planar return_to_place；scoped memory places）。
- `tests/integration/s01-s14-acceptance.test.ts` — 2（U04 stale CAS revision；V01 S06 ambiguous 不被 router 升级）。
- `tests/integration/server.test.ts` — 1（control server 幂等与 payload 冲突）。
- `tests/integration/v01-v04.integration.test.ts` — 1（goal/chat/execution/pause/resume/event 证据）。
- `tests/soak/p23-fault-soak.test.ts` — 1（60 虚拟分钟故障/重连/重建有界）。
- `tests/unit/control-service.test.ts` — 4（canonical payload 去重、conflict 不回 terminal success、CAS conflict、stop 取消非终态 execution）。
- `tests/unit/p14-p16.test.ts` — 1（web/operator 共享 store 可见性）。
- `tests/unit/s07-geometry-compat.test.ts` — 1（minor domain 升级接受/拒绝；`domainContract.major` expected 1）。

注：初始审计报告的 10/5 分布不是当前树的真实分布——当前树在同一排除条件下是 **18 个失败、跨 10 个文件**。这是当前真实状态，未按初始报告口径修饰。

### 浏览器 E2E

本轮浏览器不安装、不启动；headless E2E 与 360/768/1024 视觉验收一律记录 `not-run`，不伪装通过，对应测试不得删除。

### 仍开放（open）

- 上述当前 18 个失败测试全部仍 **not-done**，需按前提核对/实现修复或纠正错误前提后重跑。
- 61 项处置表中标注“待原开发 Agent 核实并实施”的项仍 open。
- 浏览器 E2E / 视觉验收：`not-run`（外部条件限制）。
