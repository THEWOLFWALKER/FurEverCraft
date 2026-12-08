# Minecraft 感知、导航、效果：固定源码考察与 Flash 实施任务书

状态：`not-done`（下包任务书；不是产品或测试结果）。目标：在既有 Minecraft adapter/模拟 body 中证明「同源观测 → 有预算的安全路线 → 单一派发 → 独立效果证据 → 正式读面」，不把模拟证据升级为真实 26.3。按现有 v0.3 L2/L3、[MC capability 计划](../superpowers/plans/2026-12-08-mc-adapter-capability.md) 接续。研究仅在线读取下列固定文本，未 clone、安装、运行或验证上游游戏兼容。

## 固定源码、许可与迁移边界

| 上游 | 源码中可核对的行为与许可 | 对本地的映射、明确不取之处 |
|---|---|---|
| Voyager `55e45a880755d0c8c66ca7fb5fe7962ac8974f89` | [`voyager.py`](https://raw.githubusercontent.com/MineDojo/Voyager/55e45a880755d0c8c66ca7fb5fe7962ac8974f89/voyager/voyager.py) `step` 把环境事件和 critique 带回下一轮，成功或次数达到上限即结束；`learn` 仅在成功时登记技能。[MIT](https://raw.githubusercontent.com/MineDojo/Voyager/55e45a880755d0c8c66ca7fb5fe7962ac8974f89/LICENSE)。 | 复用“反馈影响下一步、预算有上限”概念：`skills/navigation`、`EffectCoordinator`。不执行模型生成的代码、不使用环境重置补偿，也不以 critic 的文本判断确认效果。 |
| Mindcraft `e1c1fc3ffa481506c2445fc639e16dba504b5920` | [`agent.js`](https://raw.githubusercontent.com/mindcraft-bots/mindcraft/e1c1fc3ffa481506c2445fc639e16dba504b5920/src/agent/agent.js) `handleMessage` 在等待前及 dispatch 前检查中断，将命令结果作为后续上下文；`requestInterrupt` 停止各执行器；配置容许无限命令。[MIT](https://raw.githubusercontent.com/mindcraft-bots/mindcraft/e1c1fc3ffa481506c2445fc639e16dba504b5920/LICENSE)。 | 复用“等待前后重验”和“停止实际 owner”概念：`motor/controller`、`execution/action-gateway`、`control/service`。不采用无限预算、第二玩家、聊天命令或日志文本作为控制输入。 |
| Baritone `eb8894d660a440b1a8e1dd39263bcac475656ed0` | [`PathExecutor.onTick`](https://raw.githubusercontent.com/cabaletta/baritone/eb8894d660a440b1a8e1dd39263bcac475656ed0/src/main/java/baritone/pathing/path/PathExecutor.java) 比较局部运动依赖的缓存和重算，近端 chunk 未加载时清键暂停，当前/前瞻代价不可行时在可安全取消时停止；超时依据起步时的代价而不是不断下降的剩余代价。[LGPL 3](https://raw.githubusercontent.com/cabaletta/baritone/eb8894d660a440b1a8e1dd39263bcac475656ed0/LICENSE)，所读文件头为 3 或更高版本。 | `motor/action-graph` 已有 edge dependencies，`motor/controller` 已有逐步复核和局部重规划；做固定起点预算和失效证据，不移植 Java、输入注入、挖/搭策略或缓存未知区域推断。 |
| Mineflayer Pathfinder `0eb15c14c441df8a93501430ff42c2130cc11ec9` | [`AStar.compute`](https://raw.githubusercontent.com/PrismarineJS/mineflayer-pathfinder/0eb15c14c441df8a93501430ff42c2130cc11ec9/lib/astar.js) 分离每 tick 和总时限以及 `partial/timeout/noPath/success`，输出搜索代价与计数；固定提交的 [movement/测试 diff](https://api.github.com/repos/PrismarineJS/mineflayer-pathfinder/commits/0eb15c14c441df8a93501430ff42c2130cc11ec9) 按目的地和头顶危险/排除代价选择边。[MIT](https://raw.githubusercontent.com/PrismarineJS/mineflayer-pathfinder/0eb15c14c441df8a93501430ff42c2130cc11ec9/LICENSE)。 | `motor/action-graph` 保持异步 yield 和有限扩展，`motor/geometry` 保持保守 clearance/support；不复制特殊水行边、假定未覆盖块是空气、将 partial 路径当可走完整路径，或引入 Mineflayer。 |

只借鉴算法和可证伪行为，不复制代码、不加依赖，许可记录不代表已经评估再分发条件。推荐扩展现有纵向链：比新建平行观察/导航栈能避免双写和假成功；比只加诊断不会留下未被正式技能消费的接口。四个上游均不是针对本仓库原版客户端、被动 relay 或 26.3 的兼容证明。

## 执行范围/接口

- 只用正式 source composition（`serve --loopback-player` 的配对路径及同一个 Factory 的临时 `simulated` 测试装配）；用现有 fixture 端口控制时序。不新增 HTTP 注入观测/回放接口，不切旧 2D 合同。候选状态只在只读 `client-offline` 保持 `bridgeStatus.observer.minecraft`：raw-only、encrypted、断开或过期不得变成可信 body。保留唯一 Java 身体设计、原字节 relay、外部门禁默认关；不下载游戏、不启动上游或调用真实输入、截图、付费 API。
- 复用 `WorldObservation` 与 `BodyContext`、`ActionPlanner`、`MotionController`、`gatherBody`、ActionGateway/effect ledger；不新建 registry、执行器、写入口或持久 schema。生产未知是 `blocked-external`，不是空背包、原点或失败后自动重试。仅在合成可证伪链成立后记 `done-limited`。

### 1. 同源观测与差量（先红再绿）

- 所属：`src/motor/contracts.ts` 定义 `InventoryObservation`（数量 + 完整/缺失证据），`WorldObservation.inventoryEvidence?` 与已有 pose/cells 共用父观测的 context/revision/observedAt；不可回读无版本的 `body.inventory` 拼成同一帧。`src/fixtures/voxel-world.ts`（或实际模拟 body `observe` 所在文件）从同一同步采样边界复制 pose/cells/inventory；缺字段即未知。先证伪：调用旧 inventory getter 故意返回增长，冻结前后真实样本数量不变，不能确认。
- 差量在 `src/state/world.ts`/既有 `bridge/protocol` 层保持 full/delta + source/epoch/sequence fence；不要把 2D `WorldState` fallback 变成 3D 权威。`src/motor/route.ts` 的 `worldFromObservation` 只消化完整、同源的 3D 观测，未覆盖、显式撤回或过期格保持 unknown；`client-offline` candidate 不接入此转换。局部 unknown 不污染同帧已知区域；断连/sequence gap 撤销旧基线，新 epoch delta 不能继承旧数据；新 epoch 当前 full 才恢复对应域，迟到旧 full/delta 不得复活，跨 epoch 不比较 revision。复用现有断连/世代 fence，不新造可重入旧 epoch 的公开通道。
- 测试：新增 `tests/unit/mc-observation-evidence.test.ts`，投入显式 known 空气、显式 unknown、遗漏格、局部撤回、sequence 跳号、旧 full 抢占、同 sequence 重放、新 epoch delta/full 序列和超龄；断言格/域及 provenance，不只断言日志。对被拒观测断言没有转换、输入或确认。

### 2. 路线与成本（只派可证边）

- 所属：`src/motor/action-graph.ts` 用已知格 + `preconditions/dependencies` 产 `NavRoute`；`src/motor/controller.ts` 消费同一观测建立的路线，计划后、输入前用更新的同 epoch 观测复核即将派发的 clearance/support，变化只使依赖的边失效。使用现有 release/watch/CAS，已派发但观测丢失归 ambiguous/partial（不可 confirmed）；无输入的旧路线可以在预算内重规划。不要扩展现有 walk/short jump 能力。
- 沿用默认上限：`maxExpansions=20,000`、`yieldEvery=256`、控制 `maxTicks=400`、`maxWallClockMs=30,000`、重规划至多 3、每边最多 40 ticks、单次 read 250 ms、观测 max age 500 ms。规划开始/恢复及返回前检查取消和截止（含不足一批的短路）；重规划不能重置全程时间/控制预算。诊断区分 `NEEDS_OBSERVATION`、`BUDGET_EXHAUSTED`、`CANCELED` 和确知不可达；预算不足不许先执行部分路径。若收口发现现有状态名不同，映射到现有归因而非伪造新终态。
- 测试：`tests/unit/mc-navigation-feedback.test.ts` 对两个夹具用相同起终点：已知唯一/最短路线规划后，把下一步足部、头部或支撑之一变成障碍/未知；收集真实 sink command/owner release，断言无指令进入旧边；有已知替代路线可在预算内改道，无替代或缺覆盖非成功。远处无关 delta 不应把整地图清空。极小扩展/时间预算、可插入的 `setImmediate` 取消和已过期的小搜索：不得派发移动、不得超出上限、不得说不可达；测试采用可控时钟/门闩，不靠睡眠或 CI 墙钟阈值。

### 3. 效果与公开可观察链（同一条真实入口）

- 所属：`src/skills/navigation.ts:gatherBody` 以同一来源/绑定世代的 `WorldObservation` 前后对确认，比较可信的后继 revision（非仅字符串不等）、目标由 blocked 到明确 free，且有效 inventory delta 与派发回执关联并支持收集数量，才确认。缺失或未增加为 `partial/inventory-delta-unconfirmed`，单独块消失不够；断开、换世代、过期或非后继样本在派发后为 `ambiguous`，无重试。`src/execution/action-gateway.ts`/`effect-coordinator.ts` 保持唯一写 owner，既有结算 `prepared`/`accepted` 不升级为 confirmed，不新增写路由。
- `tests/integration/mc-snapshot-navigation-feedback.test.ts`：启动正式 Fastify 及真实 fixture body→router→ActionGateway，用 paired 会话经 `POST /api/v1/commands` 驱动正式现有 3D 导航/采集工具（可用 fixture-scripted provider 选择，禁止直接 stub Router 的结果）。按 request ID 映射既有 execution ID；分别读 `GET /api/v1/executions`、`GET /api/v1/effects`、`GET /api/v1/status`，按需用现有 `attach executions/effects/status`，核对 outcome 与小型固定原因、省略不可用字段、独立 sink 记录和实际模拟库存。准确日志字段如果尚无公开映射，在现有 DTO/脱敏投影加最小枚举字段，不公开原始 packet、坐标地图、帐号、授权或历史。未配对拒绝不变。
- 至少三条链：正常导航+收获确认；障碍插入触发无旧边派发且库未增（或报告 missing）时不确认收获；派发后断连/epoch rollover，放行无视 signal 的旧回包时无二次派发、效果不确认，旧状态不恢复，新的完整样本才能允许新请求。用独立 witness（sink 记录/读库/fixture 真值）而非同一个返回对象自证。并复跑既有 `tests/unit/{mc-readiness,p24-round4-cli}.test.ts` 防 raw-only / encrypted / candidate 提升。该 slice 不触及 standalone harness 新产品或 Windows 包。

## Flash 交回门禁

- [ ] 先记录至少一个正式失败 RED（分离 getter 的假收获），再顺序 Task 1→2→3 各自 RED/GREEN；负断言为实际 sink、查询或独立 DB，不改已有 skip。随后 Node22 串行 typecheck/build 与定向 Vitest（新文件 + 两个 readiness 回归，`--maxWorkers=1 --minWorkers=1`）；不要重复已由其他 owner 运行的同源码全套。
- [ ] 交回基线/提交、范围内路径、命令与计数、真实公开响应和独立 witness、未跑边界；Sol 负责共享计划/进度和最后整合。保持 RC3/RC4 不变；无可信协议身份/真实观察数据/原版加密授权来源的 26.3 真链仍 `blocked-external`。
