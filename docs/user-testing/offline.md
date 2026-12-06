# 第一次测试：确认 agent 做了什么，而不只看它说了什么

本手册测试本地控制入口，不需要游戏账号、模型密钥或真实输入。它不是 Java 26.3 兼容性测试。**本轮不要开启 Minecraft 上游、模型网络、系统输入或屏幕捕获。**

## 1. 启动一个一次性的回环玩家

在仓库根目录用 Node 22。两个终端要使用同一 Node；如果 SQLite 打不开，先记录版本和 ABI，不要删除库或锁。

```sh
node -p 'process.version + " ABI=" + process.versions.modules'
npm ci
node -e "const db=require('better-sqlite3')(':memory:'); console.log(db.prepare('SELECT 1 AS ok').get()); db.close()"
npm run build
npm run serve -- --loopback-player --no-pairing
```

仅本模式可按本手册免配对。地址为 `127.0.0.1:3000`，默认数据库 `:memory:`，身体是固定地形的 TCP 夹具，输入由假 helper 接收，决策来自脚本模型。另开终端：

```sh
npm run cli -- attach --url http://127.0.0.1:3000
```

以下是 **attach 内部命令**。先输入 `status`，记下位置；再输入 `message walk 0 3`。用 `executions` 查看执行，用 `status` 核对最终位置。消息被接受不等于到达。用 `shutdown` 请求关闭 runtime，`quit` 只退出 attach。退出内存库后记录不保留。

重新启动同一回环命令，在初始地形中单独试 `message gather stone`。对照前后 `status` 的库存、`executions` 与 `effects`：夹具库存变化与账本回执是两种读数，但世界和库存来自**同一模拟身体**。这不能证明真实拾取或理解任意采集指令。

## 2. 检查两个应当失败的入口

先关闭前一个服务，一次只开一个。用同一 attach 地址。使用交互终端时，从 serve 的启动 JSON 读取一次性 pairingCode，在 attach 输入 `pair <code>`，确认 `paired:true` 后才判读拒绝（401 不算通过）；非交互运行时，用仅自己可读的本地文件保存配对码，在 serve 和 attach 命令末尾都加 `--pair-code-file <文件路径>`。不要把配对码放进命令行、日志或报告。

|另起服务的命令|在 attach 中尝试|预期与判错条件|
|---|---|---|
|`npm run serve -- --db :memory: --profile simulated --config configs/serve-offline.example.json`|`goal set probe walk 0 3`|匿名身体没有稳定账号作用域，应拒绝 `goal-scope-unresolved`，用 `goal show probe` 检查未创建。|
|`npm run serve -- --db :memory: --profile client-offline --config configs/client-offline.example.json`|`status`、`arm`|只读、要求配对，无经核实身体和输入校准，不能 arm。姿态/库存未知不代表玩家在原点或空背包；诊断入口允许成功启动，不允许控制游戏。|

确认产品缺件与用户环境前，不要用真实账号、打开外部开关或改代码强制 arm。Web 静态构建不是浏览器验证；这里不启动浏览器。

## 3. 回环恢复和候选回放是两种不同的测试

- **恢复一个活动目标**：在新的回环实例给启动命令加 `--fixture-disconnect-on-walk 2`，attach 中输入 `goal set walk-test walk 0 3`。等待 status 确认夹具链路断开，输入 `recover`，对照 `goal show walk-test`、`executions` 和新位置。验证的是同一目标在新夹具连接上重新规划，不是恢复模型的半轮对话。attach 的 `disconnect` / `reconnect` 控制 SSE 订阅，不用于断开游戏链路。
- **免服务的协议回放**：`npm run cli -- bridge --mode play-replay --input configs/java-26.3-play-replay.fixture.json`。检查报告标记 `synthetic`；得到候选锚点不等于真实位置，不会授权输入。固定知识样本另见[知识校验步骤](../knowledge/README.md)，校验无需向运行库发布。

## 4. 显式模型续接（受限，非回环演示）

这项能力需要文件数据库、稳定账号/世界范围、活动目标和配置好的 canonical provider。不要为演示开启模型网络；离线验证用注入 transport。正常 `message`、`recover` 和 scheduler wake 不会隐式续接。

1. 在已连接的 attach 客户端使用 `checkpoint-message <goalId> <revision> <text>`。只有原轮完整执行了允许记录的工具、后续 provider 请求失败且返回 `unknown / model-turn-incomplete` 并带 `result.resumeEligible: true`，才保留该回执的 `requestId` 和 `payloadHash`。这不表示旧命令成功。
2. 正常 `shutdown`，等待清理确认。若退出不确定或下次启动必须回收 stale owner lock，不尝试续接。用相同数据库重启、重新 attach，再用 `resume-message <goalId> <revision> <requestId> <payloadHash> <text>`。若允许，它发起新的只读 provider 决策，只返回固定完成状态。旧请求 ID 重放仍然只是原回执；它不会再次执行工具。
3. 恢复只允许一次且不授权写入；目前仅记录确定的 `place_one` 与新鲜 `get_inventory` 配对，恢复轮仅允许 `get_inventory`。半对、未知结果、取消、非正常关闭、目标修订或 scope 改变不可续接。要放弃保留的旧修订，可用 `goal revise` 明确开始新计划；先核对世界事实，不要用新请求盲重试旧动作。

## 5. 失败时留下什么

记下 Git SHA、Node/ABI、入口/profile、是否内存库、触发命令、预期与实际、错误码、执行 ID、requestId（如有）及前后状态。标注哪个值来自输入接收端、哪个来自观测，哪个是 unknown。若只知道动作可能已派发，先保留回执，**不要重发来验证**。服务拒绝接管未正常关闭的库时，保留原库，不清锁、不伪造 clean。

每次试验单独记录，别混用两个终端或两次启动的输出。需要持久化测试时，每次新实验用自己的 `--db` 路径；同库重启试验只在该次实验内复用该路径，不与其他实例共享。

只提交脱敏的最小片段，可以复制下面的模板。不要上传原始 SQLite（含 `-wal`、`-shm`、备份）、原始 trace、整个终端日志、账号、聊天正文、绝对路径、API key、pairing code、cookie、bearer 或 CSRF。特别不要粘贴 serve 的完整启动 JSON：交互启动时其中可能显示配对码。先在本地检查报告；只读不等于可公开。

```text
源码 SHA / ZIP 校验值：
本次入口和模式 / Node 与 ABI（如适用）：
内存库或独立测试库（不填路径）：
首次失败步骤 / 阶段码 / 退出码（如有）：
预期 / 实际（仅脱敏最小片段）：
关闭结果：已确认 / 强制结束 / 未确认
```
