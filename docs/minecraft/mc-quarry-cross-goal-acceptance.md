# MC 采石锚点跨目标、跨 runtime 验收

`done-limited` · 基线 `7372cd20f075b31152964a74a7733fbb3f462d8c`；只增加[集成验收](../../tests/integration/mc-quarry-cross-goal.test.ts)，不改生产代码。

- 第一阶段，脚本 provider 通过正式 `AgentLoop → ProviderSession → ToolRouter` 发普通工具调用；收到 `gather_blocks` 确认后才调用 `remember_place`，收到已验证结果后才走 `navigate_to`。模拟矿格变为 free、库存为 1、SQLite 中有确认效果；锚点写在 `(0,0,0)`，身体实际到达 `(3,0,3)`，异账号 scope 查不到该锚点。
- 第二阶段关闭旧 runtime，用同一个 SQLite 文件启动新 runtime/session、不同目标和连接/body epoch，稳定 scope 不变。脚本仅以 `placeId` 调用 `return_to_place`，不提供坐标或直接写 DB/pose。成功例读回已验证锚点并实际返回 `(0,0,0)`。生产导航确认路径在停止和释放后再次检查受信观测、派发后序号/时间和连续 pose；模拟 producer 不会因重读相同状态而推进观测序号。
- 封堵变体在新模拟世界把锚点格设为 blocked；脚本收到非确认结果，身体仍在离开位置，SQLite 中的历史锚点没有被改写或当成当前到达证据。独立反转对照仅把 `blockedAnchor: true` 改为 `false`，负例在模型实际收到 `ok: true` 时按预期失败。

**独立复审：** Node 22 隔离基线只叠加新增测试（SHA-256 `1df21f3b9216ab1a6d8b127c4cdfe4adbb86f03e81b29c472bd387533e176091`）。单 worker 三文件共 9/9：新增 2、quarry-task 6、quarry-reopen 1。反转对照退出 1，随后还原副本并核回摘要。作者报告新增 2 例及相关 39 例；不与独立计数相加，也不称全仓。

**边界：** SQLite 持久化的是 scope 下的锚点和执行/effect 记录。第二阶段的模拟世界、起始位姿和库存是重新构造的，不由数据库恢复；没有跨进程游戏连续运行或真实外部模型的证据。脚本选择只验工具与动作反馈通路，不验模型推理质量。无 Windows 或真实 26.3 游戏验收。
