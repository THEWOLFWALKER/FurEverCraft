# FurEverCraft v0.3 开发工作区

普通 Minecraft Java 玩家 Agent 的增量架构工作区。当前目标 Java Edition **26.3**，沿用**原版客户端 + 只读旁路观察 + 系统输入**路线。

这是一个 **v0.3 增量工作区**：提供完整设计与可运行架构基础，**不是已完成真实客户端互通的产品**。没有真实 Minecraft 服务器/世界/client、真实 Windows 输入/截图、付费模型 API 或真实 26.3 客户端互通结果。

## 阅读顺序

`README.md` → `GOAL.md` → `PROGRESS.md` → `docs/design/` L1 → L2 → L3 → `docs/design/v0.3-implementation-handoff.md`。

执行约束以 `AGENTS.md` 为准。`docs/history/` 是归档证据，其中的 GOAL/CLAUDE/NEXT_BATCH/REVIEW 指令均已失效，不作当前任务。

## 上手

先安装 Node 22 与依赖，再跑基础检查。**浏览器本轮按用户要求不安装、不启动**。

```bash
npm ci
npm run typecheck
npm run build
npm run test:offline -- --maxWorkers=1 --minWorkers=1
```

## 当前实现与待完成

- 已有框架：版本兼容 registry/port、候选 bundle、撤权和停机、模型上下文注入与 compact、工具结果配对、模型请求重试及控制台。验证以 [当前进度](PROGRESS.md) 为准。
- 待完成：S01–S09 剩余迁移以进度表为准。协议上已有只读 PLAY 离线回放和三维观测接线。生产侧仍需完整的 26.3 注册表与区块基线、持续位姿观测、正式客户端装配和 Motor 输入校准。

现有界面语言为英文，保持一致，不另造营销首页。按用户 frontend-design-style 保留蓝白克制视觉、信息层级、未知计数、状态色、焦点与 reduced-motion。前端已类型检查/构建与展示逻辑验证，**未做浏览器视觉验收**。

离线接线回归使用本地 HTTP、脚本模型和三维模拟身体。它覆盖 CLI 指令、技能与 Motor、状态和执行回执，以及撤权后的重连。真实协议观察和 Windows 身体的接入状态见 [当前进度](PROGRESS.md)。

```bash
npm run build
npm run test:offline -- tests/integration/integration-wiring.test.ts
```

## 命令（与合并后仓库 `package.json` 实际脚本一致）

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
- 加上 `--fixture-disconnect-on-walk 2` 可在第二次走路派发后切断回环连接。等待状态显示 disconnected 后执行 `recover`，已保存目标会在新连接上重新规划，旧执行可以在 `executions` 中查看。程序限制此夹具在 `127.0.0.1` 的 simulated 模式启动。
- 若同时指定 `--fixture-auto-reconnect`，回环夹具会按有限的退避预算重连，无需手动发送 `recover`。
- 有持久化数据库和异步控制资源的 Runtime 在启动时记录停机围栏。停机证据不足的库拒绝新 Runtime 接管。可以用只读 `status --db <path>` 查看围栏状态。

## 配置模型供应商

离线模式默认关闭网络。启动模型网络时，在 Serve 配置中显式设置 `allowModelNetwork: true`，再选择 `--provider openai` 或 `--provider anthropic`，并填写 `--model`。模型密钥通过 `MINECRAFT_AGENT_MODEL_API_KEY` 或 `--api-key-file` 提供。自动重试只覆盖模型请求，游戏写动作仍走执行回执与恢复。非交互式启动启用配对时，从环境变量或 `--pair-code-file` 提供本地配对码。

## 管理离线知识

在本地已有研究清单和样本时，可以先校验，再发布到运行时的 SQLite。校验检查目标版本、路径、原始字节哈希及导入覆盖；发布时需要数据库所有权。重复发布同一来源保留原发布内容，失败不会替换当前激活的 release。

```bash
npm run cli -- knowledge:import --root /path/to/samples --manifest docs/research/26.3-evidence-manifest.json
npm run cli -- knowledge:import --root /path/to/samples --manifest docs/research/26.3-evidence-manifest.json --db /path/to/runtime.sqlite --publish
```

补齐引用后的 30 文件样本可额外传入 `--recheck docs/research/26.3-evidence-recheck-2026-11-24.json`，按固定哈希核对新增文件。原始样本的来源记录在[接口核验记录](docs/research/agent-runtime-context-compat-2026-11-22.md)。

## 当前进度与验证

唯一当前状态文件是根 `PROGRESS.md`（含本批 v0.2 → v0.3 整合记录）。v0.2 交付报告与旧进度归档在 `docs/history/v0.2-root/`。接口、SDK 和固定协议来源见 [接口核验记录](docs/research/agent-runtime-context-compat-2026-11-22.md)。

设计文档是合同，不是实现证据。本地 Node 22 离线验证不等于线上/CI/live 兼容。

## 硬边界（摘要，完整见 `AGENTS.md`）

不连真实 Minecraft 服务器/世界、不启动真实游戏服、不下载游戏 JAR/资产、不运行真实 SendInput/桌面截图、不调用付费模型 API。允许本地无引擎 TCP/HTTP 夹具、依赖构建与固定源码核实。原版客户端是唯一身体，原始字节 relay + 被动 observer，无 Mod/注入/第二 bot。秘密在日志/异常/HTTP/trace 中必须脱敏。
