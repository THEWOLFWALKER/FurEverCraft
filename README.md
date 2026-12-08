# FurEverCraft

**让 AI 作为一个普通玩家，在 Minecraft Java 世界里长期自主活动。**

你给它一个目标，而不是替它按每一个键。比如「去采一些石头，记住采石的位置，之后再回来」：它需要观察周围和背包，决定往哪里走、什么时候采集，记住去过的地方。如果中途断线，回来时先看自己在哪里、身上有什么，再决定怎样接着做。你可以从命令行或网页控制台给它发消息、改变目标或叫停它。这是 FurEverCraft 想做的玩家体验。

## 它怎样玩 Minecraft？

- **一个原版客户端，就是它在世界里的身体。** 设计上，它用普通玩家的权限，通过键鼠操作 Java 客户端。不会另开一个协议机器人替它行动，也不要求安装 Mod、读取游戏内存或在服务端装插件。
- **模型决定做什么，本地技能负责怎么做。** 比如模型提出去某处采集，导航和运动控制负责走到那里。观察来自客户端连接的只读副本；看不清前方是什么时，不把未知方块当作空气。
- **地点和目标不只存在于一轮对话里。** 空间记忆和执行记录保存在 SQLite。恢复时要区分「还没做」「已经做了」和「不知道有没有做成」，而不是重发上一条指令。

## 今天能体验什么？

v0.3 的目标版本是 **Minecraft Java Edition 26.3**。目前可以在本机体验下列回环演示：用命令给玩家发消息，观察它在固定的三维地形上移动、采集，或让它在断线后重新规划。演示使用脚本模型和模拟输入，不需要 Minecraft、游戏账号或模型密钥。**真实原版客户端长期自主游玩仍是目标，不是这个版本已验证的能力。**

安装 Node.js 22，在仓库根目录打开第一个终端：

```bash
npm ci
npm run build
npm run serve -- --loopback-player --no-pairing
```

第二个终端连接同一个运行实例：

```bash
npm run cli -- attach --url http://127.0.0.1:3000
```

在连接后的控制台里，依次试这两条命令（不是 Shell 命令）：

```text
message walk 0 3
executions
```

第一条让模拟玩家走到地形中的 `x=0, z=3`；第二条查看这次执行的记录。也可以试 `message gather stone`。这里的脚本模型只处理演示指令，不代表它能理解任意自然语言任务。

**第一次验收建议使用[离线用户测试手册](docs/user-testing/offline.md)**：它把回环行动、匿名目标拒绝和只读身体门禁分开，并提供脱敏失败报告模板。收到 Windows x64 内部测试包时，请使用[双击验收与报告手册](docs/user-testing/windows-offline.md)，不要上传数据库、原始 trace 或完整终端日志。

## 想了解更多？

- [玩家目标与产品边界](docs/design/minecraft-agent-top-level-design-v0.2.md#1-产品目标与固定边界)：为什么使用原版客户端、玩家和操作员各自负责什么。
- [v0.3 架构](docs/design/minecraft-agent-top-level-design-v0.3.md)：从模型规划、技能、输入一直到世界观察的完整路径。
- [当前进度](PROGRESS.md)和[离线验证记录](docs/superpowers/evidence/final-audit.md)：哪些已经跑通，哪些仍需实机验证。

## 开发与诊断命令

```bash
npm ci
npm run typecheck
npm run build
npm run build:web
npm run test:offline
npm run test:v:offline
npm run test:web
npm run test:web:e2e            # 本轮不运行（浏览器未安装/启动），记录 not-run
npm run test:windows:offline
npm run demo:offline
npm run demo:autonomy
npm run doctor -- --profile simulated
npm run bridge:protocol
npm run bridge:fixture
npm run cli -- bridge --mode inspect --config configs/client-offline.example.json
npm run cli -- bridge --mode play-replay --input configs/java-26.3-play-replay.fixture.json
npm run serve -- --loopback-player --no-pairing
npm run serve -- --profile simulated --config configs/serve-offline.example.json
npm run serve -- --profile client-offline --config configs/client-offline.example.json
npm run cli -- attach --url http://127.0.0.1:3000
```

说明：

- `test:offline` 运行 Vitest 离线回归，包含单测、集成、soak 和诊断。`test:v:offline` 单独串行运行集成、soak 和诊断。
- `test:web` 只做前端类型检查与构建（`tsc -p web/tsconfig.json` + `vite build`），不启动浏览器。
- `test:web:e2e` 会 `build` + `build:web` + `playwright test`；**本轮不运行**。
- `test:windows:offline` 仅跑 `tests/windows`；Windows CI 前提见 `.github/workflows/offline.yml`。
- `bridge:fixture` 与 `bridge:protocol` 都是**离线 fixture/检查路径，不是 live**。`bridge:fixture` 用 `configs/bridge-fixture.example.json` 启动本地字节回环，`bridge:protocol` 用 `configs/simulated.json` 运行本地字节回环。查看配置使用 `bridge --mode inspect`。
- `bridge --mode play-replay` 从 JSON 回放已拆帧的 26.3 候选 PLAY 样本。每项提供 `direction`、该方向连续递增的字符串 `sequence`，以及含包 ID 的 `payloadHex`。输出 `synthetic`、各类解码计数和可用的三维锚点。该模式的网络与输入门禁关闭，无法解析的碰撞几何保留未知。
- `serve --loopback-player` 使用本地 TCP 双端夹具、观察 worker、固定三维地形、脚本模型和假 helper。默认数据库为 `:memory:`。启动后用控制台发送 `message walk 0 3`，或用 `goal set walk-test walk 0 3` 保存目标。坐标是夹具中的 x/z，范围为 0–5。可通过 `chat hello` 验证普通聊天，或通过 `message gather stone` 采集夹具里的石块。首次连接使用夹具凭据模拟注册，重连模拟登录。
- 通用 `serve --profile simulated`（未连接有明确账号的身体）可用于匿名离线观察、聊天与停止；它会以 `goal-scope-unresolved` 拒绝新建目标，也不会读取或恢复账号未解析的历史执行。要体验保存目标和自动推进，请使用上面的 `--loopback-player`。匿名配置下已持久化的命令回执仍按原作用域幂等重放，不重新派发。
- 加上 `--fixture-disconnect-on-walk 2` 可在第二次走路派发后切断回环连接。等待状态显示 disconnected 后执行 `recover`，已保存目标会在新连接上重新规划，旧执行可以在 `executions` 中查看。程序限制此夹具在 `127.0.0.1` 的 simulated 模式启动。
- 若同时指定 `--fixture-auto-reconnect`，回环夹具会按有限的退避预算重连，无需手动发送 `recover`。
- 已装配的会话适配器把连接与首份可信观测限制在 15 秒内，结束阶段有 2 秒期限。失去当前观测时，旧输入不得继续；卡住的适配器在真正结束前不与新会话重叠。模型请求共享队列及重试预算，供应商挂起时保留并发占位直到请求结束，已派发的游戏动作继续按回执对账。
- 有持久化数据库和异步控制资源的 Runtime 在启动时记录停机围栏。停机证据不足的库拒绝新 Runtime 接管。可以用只读 `status --db <path>` 查看围栏状态。

### 原版客户端诊断

`client-offline` 的 HTTP 控制台只绑定 `127.0.0.1`，并要求配对。示例配置关闭上游，直接运行可检查只读服务和门禁。`attach` 的 `arm`、`disarm` 与网页共用同一授权决策。当前 `arm` 会返回缺少经验证的身体和输入校准。不带 `--db` 的 `doctor --profile client-offline` 探测临时装配，保持外部开关关闭。`npm run doctor -- --db <path>` 只读取已有 SQLite 文件，不装配 Runtime、不获取所有者锁、不迁移也不结算回执；不能从文件判断实时模型、身体或授权状态。要检查正在运行的服务，授权后的 `attach` 内 `doctor` 会汇总该服务的 capabilities、status 和 provider；授权的 `GET /api/v1/doctor` 提供服务端完整诊断报告。文件诊断和 HTTP 完整诊断的数据库聚合标为 `countScope: "database"`，`0` 表示读取成功且无记录，`null` 表示未知。

仅在已有授权的目标配置中，显式开启 `allowMinecraftUpstream` 并填写 `targetHost`/`targetPort` 后才启动 relay。`observeCandidate: true` 启用候选诊断；它只显示锚点、等待或缺口状态，不发布坐标或聊天内容。`windowsHelper` 可配置仓库内固定的 `native/windows/FurEverCraft.Helper.ps1`、`heartbeatIntervalMs: 250` 和 `dryRun: true`；该路径验证原生文件哈希并禁用原生输入。`allowOsInput` 和 `allowScreenCapture` 保持关闭。

## 配置模型供应商

离线模式默认关闭网络。启动模型网络时，在 Serve 配置中显式设置 `allowModelNetwork: true`，再选择 `--provider openai` 或 `--provider anthropic`，并填写 `--model`。模型密钥通过 `MINECRAFT_AGENT_MODEL_API_KEY` 或 `--api-key-file` 提供。自动重试只覆盖模型请求，游戏写动作仍走执行回执与恢复。非交互式启动启用配对时，从环境变量或 `--pair-code-file` 提供本地配对码。

## 独立 Agent Harness（Node 22，离线控制面）

与 Minecraft CLI 分开构建和使用；无需游戏、provider 或联网。下列 `pair.txt` 为操作者以私有权限预先创建的一次性配对码文件，两个终端读取同一路径。不要将其内容写进命令行、日志或问题报告。

```bash
npm run build
node dist/cli/agent.js workspace create --state-dir /path/to/private-state
node dist/cli/agent.js serve --profile standalone --workspace <workspace-id> --state-dir /path/to/private-state --host 127.0.0.1 --port 0 --pair-code-file /path/to/pair.txt
# 第二个终端：使用 serve 输出的回环 URL
node dist/cli/agent.js attach --url <announced-url> --pair-code-file /path/to/pair.txt
```

`/quit` 只断开 attach；结束 `serve` 可用 Ctrl+C，最终 `shutdown` 诊断和退出码才表示清理是否成功。独立模型默认关闭；兼容接口的文件配置与分轮授权见[独立入口说明](docs/harness/independent-agent-handoff.md)。[R1/R2 关键词检索](docs/harness/r1-r2-knowledge-retrieval.md)可由可信宿主选择本地语料启用；自动注入默认关闭，向模型发送检索或由知识派生的历史须获 `knowledge` 披露授权。默认使用关键词；[R3 本地向量/混合检索](docs/harness/r3-knowledge-semantic.md)须显式配置数字回环 embedding 服务及带许可的索引，不下载模型、不调用远程 embedding。也可通过[可选 Minecraft 声明知识适配器](docs/harness/mc-knowledge-adapter.md)显式挂载操作员提供的受许可本地 release；此来源仅支持关键词检索，不代表实时世界状态，默认不加载。通用文件工具、命令执行沙箱和 Windows 独立离线包仍未交付。

## 管理离线知识

在本地已有研究清单和样本时，可以先校验，再发布到运行时的 SQLite。校验检查目标版本、路径、原始字节哈希及导入覆盖；发布时需要数据库所有权。重复发布同一来源保留原发布内容，失败不会替换当前激活的 release。

```bash
npm run cli -- knowledge:import --root /path/to/samples --manifest docs/research/26.3-evidence-manifest.json
npm run cli -- knowledge:import --root /path/to/samples --manifest docs/research/26.3-evidence-manifest.json --db /path/to/runtime.sqlite --publish
```

复现 30 文件样本时，按复核清单中每项的 `immutable_url` 获取原始字节，放到样本根目录下的 `path`，检查长度和 SHA-256。导入时加上 `--recheck docs/research/26.3-evidence-recheck-2026-11-24.json`。发布需要已初始化的数据库。要创建新的临时库，先运行 `npm run serve -- --profile simulated --db /path/to/runtime.sqlite --port 3000`，按离线手册完成配对，在 `attach` 中发送 `shutdown` 并等待服务进程正常退出（`quit` 只会断开 attach），再运行两次发布，核对 release ID 和 3,344 条事实是否一致。不要用 `doctor` 初始化或迁移数据库。[原始样本清单](docs/research/26.3-evidence-recheck-2026-11-24.json)

## 当前进度与验证

唯一当前状态文件是根 `PROGRESS.md`（含本批 v0.2 → v0.3 整合记录）。v0.2 交付报告与旧进度归档在 `docs/history/v0.2-root/`。接口、SDK 和固定协议来源见 [接口核验记录](docs/research/agent-runtime-context-compat-2026-11-22.md)。

设计文档是合同，不是实现证据。本地 Node 22 离线验证不等于线上/CI/live 兼容。

## 硬边界（摘要，完整见 `AGENTS.md`）

不连真实 Minecraft 服务器/世界、不启动真实游戏服、不下载游戏 JAR/资产、不运行真实 SendInput/桌面截图、不调用付费模型 API。允许本地无引擎 TCP/HTTP 夹具、依赖构建与固定源码核实。原版客户端是唯一身体，原始字节 relay + 被动 observer，无 Mod/注入/第二 bot。秘密在日志/异常/HTTP/trace 中必须脱敏。
