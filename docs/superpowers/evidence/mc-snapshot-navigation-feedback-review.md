# MC 可信快照、路线及收获反馈 · 独立复审与修复门

当前状态 `done-limited`：通过 R2 独立验收，仅覆盖受控 voxel、synthetic TCP、配对 HTTP/SQLite 和 checkpoint fixture，未验证实际 26.3 或 Harness A。以下保留原阻断历史；RC3/RC4 未改。

R2 独立复核：核对当前树 30 份代码与测试的冻结 manifest，全部哈希一致；在相同隔离构建上只选导航五例（两实跑 RED 修复后回归、两对照、observe-only 只读），Node22 **5/5**。检查实际 sink callback 缺实时见证即拒绝，不记录新运动；cleanup 后缺实时见证不会用 `latest`，已经派发则为 `ambiguous`。保存实施方隔离 221/221 证据，不冒充联合树结果。

## 冻结包第二轮：实时见证仍有一个阻断

在实现方隔离 archive（基线 `3ca8833` + 30 文件）只改测试、不改产品，将已有「queued sink 中插入墙」「terminal release 中插入墙」各复制一条 `observe-only` 对照。使用同一个**已登记**的 `SimulatedBodyAdapter` 实例，保留原 `observe`、登记戳、sink、lease、context，仅把契约允许省略的 `peek` 用实例属性设为 `undefined`。[BodyPort](../../../src/motor/contracts.ts#L184) 为可选，[注册](../../../src/motor/observation-authority.ts#L24-L27) 和 [Factory 权限门](../../../src/execution/factory.ts#L319-L329) 不要求同等原子读，不存在能排除此 adapter 的强合同。

独立 Node22 定向实跑 **2 对照通过、2 反例失败（退出 1；只选 4 项）**：带 live peek 的 queued 插墙路径零 walk，observe-only 路径独立真实 sink 收到 **1 次 walk**；带 live peek 的 terminal-release 插墙为 `ambiguous`，observe-only 却返 `confirmed`，且未追加动作。使用同一手动时钟与现有 gate，未用 timing/fake 成功替代。隔离测试见 [witness](/tmp/fec-mc-review.bhCcQ1wj/tests/unit/mc-navigation-feedback.test.ts#L66-L117)；这是新增实跑 RED，不否定同一冻结产品在原 218 项矩阵上的实施方报告，也不是并树测试。

同一根因在 [controller dispatch](../../../src/motor/controller.ts#L589-L607) 悄悄取原 `sample`，在 [controller finish](../../../src/motor/controller.ts#L200-L224) 取缓存 `latest`。修复合同：read-only observe 仍可工作；没有同绑定、同 lease 的同步实时窥视或明确等价原子 sink 见证，就不能取得运动派发权，不能把旧帧当到站确认。允许在能力/准入层明确把 observe-only 降为只读，但 sink 和 terminal 都必须 fail closed（包括开始可用、队列或释放期间丢失见证）。固定反例：队列中丢 runtime 见证 → 零 turn/walk/jump；已发最后一步在释放期间丢失 → `ambiguous`、释放仍尝试、不追加派发；仅观测读取正常，未改动的 live-peek 正例仍可 confirmed。若改为终态有界异步读，必须实际发生在 cleanup 之后且授权/期限/revision 同样通过；不能拿最后一次 cleanup 前读取顶替。

## 第一轮阻断（历史）

1. **收获 successor 会误确认。** [navigation.ts](../../../src/skills/navigation.ts#L301-L324) 允许缺失世代相等、缺任一 `worldRevision` 回退到 body revision；数字 revision 增长时不比较 `observedAt`，opaque revision 的时间分支容许相等。虽声称目标格 revision 增长，验证只读 free。接受对象前以绑定的 producer/可信进程内采样合同确认 provenance，不采纳帧自报；前后须同 adapter 实例、绑定世代、context（account/world generation/dimension + connection/body epoch）、形式已验证的严格递增世界/观测序号及严格增加且有限合理的采样时间；目标格前后均须明确记录且目标格版本确已推进。不要以读取时间、`+1ms` 填充或同 revision 新对象伪造 successor。默认 fixture 应由受控虚拟时钟/采样事件真正推进。派发前权威缺失拒绝（零 dig）；可信前置后，派发后的缺失/时间相等或倒退/opaque revision/断线换代均 `ambiguous`，独立 sink 恰一笔，无重试；同源可信 successor 但缺库存或未增长才 `partial/inventory-delta-unconfirmed`。确认要求现有回执、明确 free、适用 inventory 证据同时成立。
2. **绑定来源与公共库存。** 复用 [Factory 受控装配](../../../src/execution/factory.ts#L289)、[attached BodyPort 和 context 核对](../../../src/motor/contracts.ts#L198-L220)、已有 `leaseContextEpoch` 及 `observer` 世代；在该装配边界由可信 producer 准入 adapter/绑定并签发不可由普通帧字符串伪造的进程内来源。允许测试显式注入经此受控端口登记的 `simulated`，默认没有真实 `observed-server` 授权；synthetic/candidate、复制对象自称 observed-server 不获信任。`worldFromObservation` 的字符串 allowlist、`matchesBodyObservation` 的 source 相等都不足以构成授权。`get_inventory`/status/model context 的 frame 升级须同一绑定检查及真实 age（当前 `observationInventory` 只看 `freshness/gap`）；`ProtocolBodyProjection` 的 slot 0 只是单槽，不应标 `complete` 整体库存。无可用库存在 `get_inventory` 稳定拒绝/`inventory-unavailable`，status 省略 count，不回退旧 getter/legacy bridge，不返回 0。已验证既有 planar fixture 的 `get_inventory` 协议与 [checkpoint v1](../../../src/providers/checkpoint.ts#L34-L40) 对 `{count,freshness}` 仍相容：不修改旧 bounded 记录格式、不从旧历史 count 推断当前 count；新增当前读取未知不进入可恢复 confirmed history，不能伪造 fallback（保留合法旧 checkpoint 的 read-only 续轮与无写边界）。
3. **route 的最新帧和预算。** [controller 的 step preflight](../../../src/motor/controller.ts#L304-L341) 检查 `before` 后，`executeStep` [另读 `initialRead`](../../../src/motor/controller.ts#L425-L471)，未校验就 orient/walk；转向等待之后也不复核 clearance、预算或同 binding。最后 `finalRead/settle` 仍可接受换代帧，`undefined===undefined` 并非有效绑定。把同一个受信 frame、步依赖/起点与权威 binding/lease 选定并贯穿最后派发；在每个 await（转向/观测/控制）后，所有移动和转向实际提交前，及 post-dispatch 到站确认前重新核 deadline、owner/epoch、signal、当前帧/适用依赖。如果新障碍正好出现在 `initialRead` 或转向后，则旧边零 walk/jump；允许只有在同绑定、有证据且剩余预算内改道。证据丢失已派发不得 confirmed/replan 当作未派发，保留 ambiguous 与尝试释放；stop/release 不受行动截止剥夺。`planRouteAsync` 在 `setImmediate` 后用 `search.next()` 前少一次 guard，仍能多搜一批；用确定性计数验证取消/超时时没有续批，不只看返回 enum。全程同 deadline/累计 ticks 与 replans，最后派发前在精确截止时用 `>=`；若承诺全程 expansion budget，则累计消耗、replan 不重置，勿凭空新增 API 指标。

## RED/GREEN 交接（主写 Sol 与复审 Sol 分开）

- 同一个 paired Fastify/真实 Router→Gateway fixture：分别注入双帧无 binding、缺一方 worldRevision、有数字增长但采样时间相等/倒退、opaque 不等同时间、目标格版本不变、自标 `observed-server` 或 slot-0 投影、标 current 但已超龄。使用可控虚拟时钟/样本门闩，确认原行为失败后才修改。支撑正例的真实 fixture 更新、独立 sink、实际库存、`GET /api/v1/status` / `executions` / `effects`，不是 mock 成功值。
- 在合法初查后、`executeStep` 最新读或 yaw settle 注入障碍；在 read 已发出但返回前推进 deadline 或切换独立 generation；在计划让步后复用真实计数断言 no resume expansions；在最后一步已派发后放行迟到旧样本/新 epoch 似达到位样本，测 ambiguous/释放且无二次 dispatch；旧 delta/full 不能恢复旧缓存。对正常改道保留 `NEEDS_OBSERVATION`/预算/不可达的区别。
- 跑实际既有模型 checkpoint 跨进程回归 + 新正式 `get_inventory` 负样本，独立核受限历史没有把未知写成数值、合法旧 checkpoint 可读而工具看当前真实证据。证据分类：fixture、原 raw-only/encrypted 拒绝、真实 26.3 外部门槛互不替代。无游戏、网络 provider 或 Windows 执行。完成后汇报实际用例数、路径、见证与限制，由独立 Sol 复审，再决定更新共享 PROGRESS。
