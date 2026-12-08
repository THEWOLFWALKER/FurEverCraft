# 独立 Agent Harness：工作区完整读写、隔离执行与可选 Minecraft 适配器

**性质：用户已批准直接实施的目标设计，不是已实现或已交付能力。** 审阅起点 `0082c73`。新目标优先于此前“只读临时笔记”范围；旧 Linux/Windows 测试、用户 smoke、RC3/RC4、SQLite 游戏效果与游戏授权均不得自动升级。本设计不修改旧入口或发布物。

## 1. 用户要用什么

在没有 Java、游戏账号、Bridge、虚拟玩家或游戏世界的机器上，用户能创建一个持久工作区、选择模型、下达目标，观察 Agent 读项目、编辑多文件、运行编译/测试、读取失败输出并继续，必要时暂停、取消、改目标或重开会话。命令可以运行**不受信任的任意项目代码**，不是一组预写 demo；不能触碰宿主文件、秘密、设备、服务或网络。完整读写指工作区中的普通文件/目录可按额度创建、读取、修改、移动和删除，包括二进制文件；不是宿主管理员权限，也不包括设备、挂载、任意链接、破坏隔离或无限执行。静态咨询笔记不能代替上述交付。

**安全与产品口径：** 把已声明、只读、无凭据的 OS/工具链镜像视为执行环境，不冒称命令“连系统库也不能读取”；所有**用户数据**读写仅限该工作区，命令的临时空间独立、运行结束丢弃。没有合格隔离器的机器可使用已经独立验证的能力；其余逐项标 `unavailable`，若没有安全文件后端，连文件操作也拒绝。没有可运行命令绝不叫完整 Harness。隔离针对恶意项目/模型输出与子进程，不声称抵御可信宿主管理员、已失陷内核/虚拟机管理器或所有侧信道。

## 2. 当前起点与取舍

现有 `src/agent/router.ts` 内置工具列表、参数表、游戏 switch 及 AgentLoop；`src/providers/session.ts` 已有规范历史、工具配对、预算、取消检查和实际 `modelProvider.complete` 派发；`src/providers/tools.ts` 直接导入游戏技能 registry；`src/agent/model-context.ts` 直接读 bridge/body/goal/place。`src/execution/factory.ts` 是游戏装配根，不宜用虚构 account/world 复用它。`src/agent/workspace-tools.ts` 是以路径为中心的原型；stdin note 是独立受限咨询；现有 relay/Windows helper/launcher 子进程证明了进程监管的一部分，**均不是通用文件/命令隔离器**。

| 方案 | 可以复用什么 | 决策 |
|---|---|---|
| 在旧 Router 加工具、给 `serve --profile simulated` 加 shell | 很快看见工具调用 | 否。伪造游戏身份，继承混合权限；`cwd`、过滤命令字符串、Node 权限参数、普通 `spawn` 或同权 IPC 都不是隔离。 |
| 复制另一套模型循环/持久化再用 HTTP 调旧游戏运行时 | 初期可各自运行 | 否。两个逻辑调用身份、重试/取消及效果所有者会分歧；不设第二个游戏写入路径。 |
| **同进程可信 Core + 版本化工具扩展 + 外隔离 worker** | 提取现有 canonical provider 协议、请求身份、deadline 与有界事件语义；保留旧 MC 执行器 | **选用。** Core→扩展的普通函数便于类型校验与测试；不把第三方任意 JS 插件当隔离。宿主 broker 与受限执行环境之间才用窄 IPC。IPC 本身只传数据；安全来自 OS/VM 强制边界，不来自换个 PID。 |

## 3. 模块边界与权威来源

以下是拟增模块，不假定路径/API 已存在。依赖为 `entrypoints/agent-{cli,http} → harness/composition → harness/{core,storage,providers,tool-registry}`；`adapters/{workspace,minecraft} → harness/ports`。Core、默认 CLI/HTTP、默认 registry 和 provider 不导入游戏、游戏 SQLite、renderer、helper 或具体 OS sandbox。只有 composition 能选具体 provider、插件、存储和隔离实现；启动无 MC 模式甚至不加载其模块。用 TS 导入图及运行时模块加载哨兵验证，而非按文件名 grep。游戏版继续使用受约束的原版客户端，不引入第二玩家。

- **Core** 拥有 session、goal/revision、decision/turn、cancel generation、工具调用/效果状态机和任务调度；模型只提议，不能选择用户、workspace root、镜像、网络开关或赋权。**Host** 拥有 workspaceId→不可变卷身份、操作者授权、密钥、provider 实例、子进程与资源回收。**Worker** 只持本次 sandbox capability；项目代码拿不到 broker 凭据、agent API、数据库路径或父进程句柄。
- 工具由一个 descriptor 注册：`id/version, inputSchema, resultSchema, effectClass(read|write|control-write), requiredCapabilities, admission, invoke`。具体游戏 `start_skill` 的动态分类由 MC 扩展提供；未知工具在分类/调用前拒绝。schema、模型发现、真实 invoke、HTTP capabilities 使用同一份已经筛过的集合。读可以有限并行，单工作区写/命令独占，同一批 mutation 按模型顺序；registry 拒绝重复名。`exec` 即使名为“test”也归写。`cwd` 是 workspace **相对目录**，不是 authority。
- **实际模型派发**：从 pinned session policy + 本轮新鲜 host 能力构造 prompt/schema；canonical session 的普通路径、队列、重试、恢复路径都显式注入 registry/context，不能遗留静态 `defaultTools`。模型请求前、工具调用前、结果接收后均检查 scope/revision/generation。schema 不展示 ≠ 权限检查。工具结果、项目 README、命令输出都是不可信数据，不是系统指令。供应商重试只重试模型请求，不能重放写或命令。
- 正式模型接口选 OpenAI-compatible Chat Completions（含工具调用），不是 Minecraft 控制 HTTP 的别名。实现/验收仅用内存 transport 或 127.0.0.1 兼容服务夹具，不调付费 API；endpoint、model、网络权限与按 workspace/session 绑定的内容披露权限必须显式选择，拒绝重定向及未授权历史/重试。默认无外发。只有 operator 单独允许的 endpoint/model、workspace 数据类别与本轮内容披露才可把限定片段交给远端模型；没有授权则拒绝该轮而非“自动切云”。网络 provider 在可信宿主侧，密钥只交 provider transport，不注入 prompt/worker/子进程；既有 model-network gate 不是自动授权项目内容外传。令牌、任意命令输出、文件正文和 provider 错误原文不进公开日志、SSE、诊断或可分享报告。测试用内容/环境哨兵，不靠正则宣称可识别所有密钥。

## 4. 工作区与隔离选择

**MVP 的工作区是 operator 创建的、独占且持久的 managed data volume，而不是把任意宿主目录递归映射到来宾。** CLI 返回 workspaceId 和用户可用的 import/export、读写/操作命令；重开使用原卷。已有宿主项目显式导入普通文件；导出到操作者明确选择的新目录，默认无覆盖，不自动双向同步。导入/导出属于单独的本地受信 operator 操作，不在模型 schema、远程 API 或命令工具中。按句柄遍历、拒绝链接/重解析点/挂载/硬链接别名和特殊文件，限制总字节/文件数/深度，归档成员同样校验；失败不替换目标。**不承诺原宿主项目原地修改**；如果用户把该语义定为必需，须单列宿主独占目录、并发 rename/alias 等技术验收，未通过不降级为直接 bind mount。已决定采用托管卷与显式导入/导出，本项目不等待再次选型。

- 文件工具：`fs.list/read/search/stat/write/patch/mkdir/move/remove`；支持有界分页、分段二进制与哈希、预期旧版本/不覆盖条件；删除树须显式递归且受预算。仅接收工作区相对路径；拒绝绝对、`..`、UNC、盘符、ADS、设备名、编码/大小写别名歧义、符号/硬链接跨界、特殊文件和 volume root 删除。不能仅 `realpath` 后再按路径开文件。broker 在**相同的沙箱卷**中按根目录句柄逐段打开/重命名（Linux 支持时用 `openat2` 的 beneath/no-symlinks/no-xdev 或等效可验机制），校验最终对象并在同一 FD 读写；若平台不能证明这些语义，使用已验证的 guest 文件 broker 或拒绝。`fs` 和 `exec` 要看见同一内容、同一代，不允许一份真实、一份 fixture。
- 命令工具 `exec.run({argv,cwd,deadlineMs})`、`exec.status/cancel`。argv 结构化，默认无 shell 拼接；可以调用镜像内声明的 shell 运行任意项目脚本，**安全不能依赖 argv 黑名单**。使用持久工作卷的单次可写 overlay/快照；基础镜像只读，容器临时层不导回宿主。非特权 UID、独立 PID/mount/user/IPC/network 空间（或隔离 VM），禁止宿主网络包括 loopback/DNS、设备/共享剪贴板、主目录、SSH agent、Docker socket、host proc、service account、宿主 env、凭据缓存及继承 FD；只开放受控 stdout/stderr 与不可回连 host 管理面的 IO。工具镜像仅含明确版本的 shell/解释器、运行库和选定构建工具；不要挂整个宿主 `/usr`/Windows 用户目录。镜像中没有的编译器/依赖返回缺件，不联网自动下载。命令可自行组合图片中已有程序，不承诺可编译所有语言。
- 限制 CPU/内存/进程树数量/输出/文件数/卷大小/壁钟；持有整个作业或 VM 的取消句柄，结束前确认所有子孙退出。命令 API 不获宿主 PID/kill 权限。worker→host 协议绑定版本、operationId、workspaceId、grant epoch、deadline、序号、最大帧；未登记/迟到/超额消息拒绝，heartbeat 失效撤权；不接受任意 host path、spawn、通用 RPC。隔离进程的 stdout 不能伪装成 broker 控制帧。
- **平台实现与验证门槛**：Linux 首选 rootless namespaces + verified immutable rootfs、seccomp、资源控制与专用 workspace volume；后端缺 userns、mount isolation、作业树回收或有效 quota 时命令拒绝。Windows 普通用户启动时先自动只读检测已有受支持后端、权限与已校验镜像；检测不触发 UAC、不安装组件、不启用 Hyper-V、不改防火墙/系统策略。功能枚举或 Hyper-V 存在不是隔离证明。仅在实际启动受管作业前完成无秘密的运行探针，失败明确拒绝，不回退到宿主 shell。完整执行可使用预先配置且经过认证的 **Hyper-V 隔离 VM**，版本固定的最小 guest/工具镜像，持久 workspace 虚盘，无 vNIC/共享目录/增强会话/宿主集成，窄 host-initiated channel 进入 guest supervisor。其文件语义/工具链是 guest 语义，不声称原生 Windows 编译器。普通 Windows Job Object 适合追踪退出，不限制文件/网络；仅用 Job Object、PowerShell、WSL 默认互通、Docker 默认挂载或裸 AppContainer 名称均不签安全通过。无法安装/启用 Hyper-V 的 Windows SKU 明确 `exec unavailable`；若以后改用 AppContainer/ACL/WFP 必须通过同一负例、树清理与别名测试，不能作为未验 fallback。
- **Windows 无 npm 的交付**：固定 commit 构建 host CLI/HTTP、portable Node、匹配 ABI 的 SQLite native、双击/命令入口、broker、签名/哈希清单与**合法可分发的**离线 guest/toolchain 镜像；预检 OS SKU、架构、虚拟化、镜像完整性、作业/卷/拒网策略，再运行隔离探针。用户不需 npm、在线安装或更改执行策略；需要管理员预置系统功能时明确说明，由操作员批准，不由 launcher 提权。宿主无真实凭据的 Windows x64 断网实测解压启动、禁用 Hyper-V 拒绝、执行隔离探针、实际取消并回收、数据重开才可宣称 Windows 完整执行；旧 ZIP 不是此产品。若镜像授权/运行时依赖不能分发，列精确缺件，不出名为完整的 ZIP。

## 5. 生命周期、未知效果与恢复

- 与游戏库分开使用一份业务 SQLite 和 workspace 卷（数据库、镜像、IPC 都在 workspace 外）。稳定 scope 为 `operatorId/workspaceId/sessionId`，不借用 MC account/world；目标带 revision，运行带 boot/owner/generation。需要单所有者锁、interlock、显式 clean handoff；模型无权删除锁或“恢复”不明后台作业。操作员可列会话、查询目标和效果、修订/暂停/恢复/取消；新 owner 在观测卷代、作业状态和授权之后才能重新规划。历史只保存经批准的有界结构化摘要/工具组及引用，不持久化密钥或全量项目正文；恢复补读当前文件，不伪称模型原生 continuation。
- 为每次 write/move/delete/exec 分配 logical operationId + requestHash + expected volume generation。持久 `prepared` 成功后才可派发；可能派发前持久 barrier；相同 ID+hash 回放原收据，不同 hash 冲突。提交路径：对当前基代建隔离可写代→执行→作业树确认清空→校验额度/文件类型/策略→后端以原子 CAS 激活新卷代，绑定不可变的 `operationId/hash/base/new` 提交凭据并同步→在账本结算。MVP 可用独占暂存目录+不可变代+原子 manifest 替换而非昂贵全卷快照；前提是在断电/重开下能证明上述顺序，并有空间上限。不能把 SQLite 和文件系统的两次写假装为一个事务。
- `exec` **退出码**与**文件效果**分开：正常退出且树已停止，非零测试退出也可提交本次受限工作区修改（例如失败日志），报告 `{exitCode, workspaceEffect, revision}`；杀进程、超时、断线时未发布的 overlay 默认丢弃并报告可证明的未发布。pause/revise 成功回执的线性化点是持久 fence：在同一工作区提交序列内更新 goal revision/generation，禁止任何旧代未发布 overlay 此后激活；仅最后一次先读状态再异步 rename 不够。已先发布按原 witness 记账，不回滚谎称未发生；失败/无法证明 fence 不返回成功。停止作业与发布闸分开报告。取消先 fence 旧代、停止树并等待；与提交并发时读同一提交凭据裁决，不承诺撤销已提交文件。receipt 丢失/提交结果不明为 `unknown`，不得自动重跑 shell 或补写；恢复只能用同 operationId+hash+父代的持久 commit witness，不以文件“刚好长得一样”确认。树退出、卷代或 interlock 不可证明时冻结 workspace 写与执行，只许诊断；读已知可信的已提交版本须标明版本。无法证明资源已释放绝不标 clean。

## 6. 正式入口与 MC 渐进迁移

拟议 CLI：`agent workspace create/import/export`、`agent serve --profile standalone --workspace <id>`、`agent attach`；CLI 与已配对的 loopback HTTP 共用控制服务。拟议 HTTP：`GET /api/agent/v1/capabilities|sessions|operations/:id`，`POST /api/agent/v1/commands` 用 requestId/expectedRevision 提交 `session.open,goal.set,message,pause,resume,cancel,shutdown`；有界 SSE 重用 cursor/boot/resync 语义。auth、CSRF/origin、单 owner、分页、unknown 不显示 0 都保留；不向请求方提供任意路径、shell 管理口或 sandbox 测试后门。CLI detach 不停止 Runtime；shutdown 等待所有者的 release 证据。

1. 先交 standalone 的 provider→工具→真实文件/内部命令纵向链，无 Minecraft adapter import 或模拟桥。旧 MC CLI、Windows RC、门户及数据库不动。
2. 将通用 provider 类型、session、工具预算、逻辑调用身份、读写排序提至中性包；现有 MC 工具通过 descriptor 适配，旧响应兼容测试双向运行。按入口切换，不在一个请求上双派发。游戏 session UI/goal/scope 只在 MC composition 注入。
3. 后续才将 MC 注册为可选 adapter；稳定工作区授权不能代替游戏身份。Core 只取得插件的结构化结果引用；MC Executor/ActionGateway/EffectCoordinator 仍独占真实游戏派发、lease 和效果结算，不以通用 ledger 覆写 MC 权威。模拟、候选观察、真正客户端证据分层不变；`allowMinecraftUpstream`、`allowModelNetwork`、`allowOsInput`、`allowScreenCapture` 继续独立默认关。shell 不能通过外网、IPC、设备、桥或 helper 旁路游戏控制。无 MC 时只报告 `adapter not installed`，不创建 FakeClientBridge。

## 7. 可证伪的首条 E2E 与分阶段退出标准

**第一条先红再绿：** 从构建后的 `agent serve --profile standalone` 用临时 managed workspace 启动；单独的 attach/真实 loopback HTTP 下目标“修好此项目的加法函数并运行测试”。注入本地 provider transport（真实 canonical loop，非通用智能证据）；让它先执行卷内已知会失败的测试，再读、patch、再执行。事先由独立检查者固定测试内容/哈希。验收须同时看到：第一次真实非零退出/断言错误；第二次真实退出 0；新进程重开后读到预期源码且测试文件未被篡改；同 requestId 重发不再写或执行；宿主未启动游戏组件。伪造工具结果、改测试为恒成功、改成直接调用类都应让此例失败。若隔离 backend 不可用，此 E2E 必须报告缺件；mock backend 的通过不能替代。

| Gate | 必须能观察的反例与退出条件 |
|---|---|
| G1 权限/文件 | 两工作区用不同哨兵，模型不能用路径、scope 或工具伪造读取对方或宿主；文件轮换/链接/reparse/硬链/导入导出错配、并发 rename、越 quota 全部失败闭合。成功断言由另一 reader 从已提交代核对字节。无 model 网络授权时 transport 调用计数为零。 |
| G2 命令隔离 | 真实运行 workspace 脚本，能读写本卷并调用声明工具链；读取宿主哨兵/环境秘密、写镜像、访问宿主 socket/DNS/loopback、探测控制 DB、继承句柄均不可得。脱离父进程的子孙、满输出/超时/满盘均受控，销毁后客观验证无作业存活。禁用隔离特性时不 spawn 宿主命令。对照“只设 cwd”的隔离假实现应被探针识别。 |
| G3 故障恢复 | 在 barrier 前、执行中、volume publish 前后与 SQLite settle 前后，用独立进程故障注入；分别验证零派发、unknown/有 witness 才结算、不重跑；并发修改目标、重复 requestID、取消与迟到回包不能复活旧操作。相同文件最终值不能充当因果证明。 |
| G4 正式入口与迁移 | CLI/HTTP 对同一 owner 返回相同 scope/效果，未配对不能读写，SSE/diagnostics 无秘密。跑历史游戏回归（未解析 scope、候选只读、停止释放、accepted≠effect、unknown 不重派），验证新 core 未加载 MC、旧 adapter 未获得 workspace 权限。 |
| G5 分发 | Linux 已验证后端与 Windows 实机分别验收；干净 Windows 机器无 npm 离线解压、可见逐能力状态/明确缺件，并重新跑 G1–G3 而不只跑菜单 smoke。分清模拟 provider、真实 sandbox、目标 OS、真实外部模型、真实 Minecraft，不从任一层外推另一层。 |

**未完成边界与实施决定：** Phase A 的独立控制面已按[交接范围](../../harness/independent-agent-handoff.md)验证；仍没有通用持久 workspace/卷提交协议、已证明隔离的命令执行或 Windows 独立 Harness 包。真实 Minecraft 及真实 provider 仍按各自授权验收；它们不是验证独立 Core 的前置条件。请 builder 重点检查：专用卷与原地编辑的用户预期、OS 隔离能否在目标 SKU 上失败闭合、跨 DB/卷恢复证据、以及是否仍有从普通模型 loop/旧游戏路径逃逸的派发。托管卷及显式导入导出已选定；Windows 默认普通用户只读检测，无可证明后端时诚实禁执行。按同日实施计划直接推进，不重复征询技术选型。

## 7.1 知识检索（Goal rev20，尚未实现）

- 中性、只读 `knowledge.search` → `knowledge.read`（entry/chunk），经同一 descriptor registry 和发布授权登记；模型不提供 scope、卷根、来源许可、版本信任或 embedding endpoint。scope、release/version、namespace/来源权限在候选、计数、游标和读取之前检查。命中只回最小标识与引用；错 scope/版本不能借 ID 或续页泄漏存在性。MC 来源是可选 declared knowledge，不是实时观察，也不成为独立 Core 的静态依赖。
- 检索默认关闭，操作者可以单独打开本地 keyword；宿主按完整 UTF-8 序列化预算、相关性、去重和引用拼装上下文。正文是数据、不能替代目标指令；外发须经本轮 `knowledge` 类别授权，不能借已有 `history/status` 放行。词法查询和读取可不联网；不含任何已实现的向量能力。
- 可选本地 vector/hybrid 以后独立开关、单独验收，不安装/自动回退到远端；远端 embedding 另需明确同 endpoint/model、数据类别、范围、额度和有效期的 grant（不同于 chat grant）。缺授权时无 transport，索引构建/持续文件扫描不得默认开启。

## 8. 执行依赖、可并行边界与现场交付

阶段中的“现场”指操作者从正式产物/公开入口复核，而非阅读内部对象；以下为未来工作，不表示已运行。

| 阶段 | 前置 | 可并行 / 不能并行的边界 | 交付与现场验收 |
|---|---|---|---|
| A 合同冻结 | 已获实施授权；冻结接口，独立复核不阻塞无冲突开发 | Core ports/调用身份与隔离 threat model 可分工；先共同冻结 grant、operationId、volume witness 和拒绝码，再写调用方 | 冻结工具合同、provider 披露策略、能力矩阵。现场在无 MC/无 backend 环境启动独立入口，读到具体 `unavailable` 原因；未授权请求不能触发进程或模型。此阶段不交付可执行沙箱。 |
| B Linux 安全底座 | A；具备受支持内核、固定镜像与资源控制 | 宿主 broker/guest supervisor 与卷代存储可分工；独立第三方写 G1/G2 观察器，不能由后端 mock 自证。待真实约束满足前不对 agent 宣告 exec | 可验的 Linux 执行器、managed volume、作业句柄与健康检查。操作者在专用试验 workspace 从 backend 自检看到允许的正例与拒绝的哨兵；关闭关键内核功能，能力立刻不可用。 |
| C 第一个纵向切片 | A 的接口；G1/G2 核心负例先过才可合并发布 | 在 B 进行时可并行做独立 composition、provider 注入、CLI/HTTP 与红测；不得发布“暂用 host spawn”的版本。集成只用一个真实后端 | Linux standalone 本地预览：从正式 attach 下目标修加法、观察先红后绿、确认磁盘改动。见下列模块/测试入口。仅固定 fixture provider，不把它当通用智能完成。 |
| D 完整文件与长会话 | C；真实后端能安全读改与执行 | 文件能力补全、历史摘要/披露策略、operator import/export 可各自开发；涉及同一可写卷的修改统一走 CAS 提交，不能绕过 C 的效果 owner | 完整文件 CRUD/搜索、冲突、multi-file 变更、有界诊断、暂停/恢复与取消；操作者改目标、断开 attach、停止后重开，检查旧命令不重跑、unknown 可查，体现在 G3/G4。测试供应商仅需本地注入；真实在线使用必须另开 gate。 |
| E MC 迁移 | C 后才抽取稳定的中性接口；D 的 ledger/所有权语义定型后才切写入口 | MC 只读 adapter 可与 Windows 打包并行，不能双跑旧/新写器；单步迁移后再去旧路径 | 同一发行物能分别启动无 MC harness 和旧 MC 入口。现场无游戏仍可完成 C；回环游戏用旧请求 ID 回放不再派发，candidate 不能 arm，符合 G4。未经真实客户体验收不称真实 MC 可用。 |
| F Windows 独立交付 | A 后可做镜像许可/SKU/Hyper-V 预研；发布需 B–D 合同、可分发镜像、Windows 目标机 | Windows backend 与 E 的 MC adapter 独立；无需等真实游戏。Windows 构建/原生运行/清理是独立门，不继承 Linux 的绿测 | 不含 npm 安装步骤的全新发行包和校验值、前置检查/停止报告，按 G5 在联网关闭的实际 Windows 上跑完整 C 操作和 G1–G3；禁用虚拟化时演示诚实降级。现场缺目标机或缺镜像许可只报告缺件，不替换 RC4。 |

**首个 vertical slice 的候选落点（路径为建议，未创建）：**

- `src/harness/core/runtime.ts`、`src/harness/core/tool-registry.ts`、`src/harness/ports.ts`：实现 session / goal / 调用身份 / cancel generation、单一 descriptor registry 与 workspace lease；先只交付 `fs.read`、`fs.patch`、`exec.run`，其余未实现工具不出现在 schema。
- `src/harness/providers/decision-loop.ts` 与既有 `src/providers/session.ts`：实际走 canonical 调用和 paired tool results；显式注入工具分类、prompt 与 capabilities。只有 MC composition 才把游戏 classifier 注入；不要为切片复制另一个 provider retry loop。
- `src/harness/storage/operations.ts`、`src/adapters/workspace/volume.ts`、`src/adapters/workspace/linux-worker.ts`：一条可 crash 的 operation→overlay→commit witness→receipt 链；主测试通过真实子进程而非 `FakeClientBridge`。资源凭据由 broker 持有，用户代码不能复用其 IPC。
- `src/harness/composition.ts`、`src/cli/agent.ts`、`src/server/agent.ts`：用中性装配进入 HTTP/CLI，不经现有 game RuntimeFactory。新独立二进制入口（例如编译为 `dist/cli/agent.js`）只依赖 Harness，不从会静态导入游戏的旧 `main.ts` 引导；现有游戏 CLI 此阶段不改默认行为。
- **未来测试入口：** `tests/integration/harness-standalone-cli.test.ts` 用构建产物启动 `serve`，attach 发同一正式命令并核验独立读盘结果；`tests/integration/harness-linux-boundary.test.ts` 用无害哨兵验证文件、网络/FD、作业树及后端缺失拒绝；`tests/integration/harness-volume-reopen.test.ts` 用两个独立 Node 进程验证 commit witness 与同 ID 不重复。建议在目标 Linux runner 先构建，再以 `npm exec -- vitest run tests/integration/harness-standalone-cli.test.ts tests/integration/harness-linux-boundary.test.ts tests/integration/harness-volume-reopen.test.ts --maxWorkers=1 --minWorkers=1` 串行验收。普通无隔离 CI 另测 `unavailable`，不可把缺后端视为这三项产品通过。
- **进度切点：** B 的隔离正反例未满足，不开放 C 的命令；C 的 CLI/HTTP 红绿与独立卷观察未满足，不称有独立 Agent 产品；D/F 未满足，不称具备完整文件能力/Windows 免 npm 执行。