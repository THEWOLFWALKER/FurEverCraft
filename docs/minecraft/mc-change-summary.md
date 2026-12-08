# MC 目标相关变化摘要（模型反馈）

状态：`done-limited`（离线 synthetic/fixture 正式模型回环已验证；真实 26.3 / 真实服务器观察仍未验证）。基线 `352cea0`。本包不改通用知识模块或 Windows/打包。独立验证及其边界见[复审记录](../superpowers/evidence/mc-change-summary-independent-review.md#独立终审按实际请求确认)。

## 1. 此前的模型可见面

正式 MC 模型路径是 `createRuntime` → `AgentLoop`/`ProviderSession`，每轮由 `createModelContextProvider().read(goalId)` 生成一份 system JSON（`src/providers/session.ts`）。加入本包前它只含：

- `body`（dimension/connectionEpoch/bodyEpoch）、`goal`、当前 `observation`（source/revision/freshness/gap/pose）、可用技能、历史地点引用。

因此模型只能看到“当前这一帧”的元数据；看不到跨轮变化、障碍插入、待观察/未知、库存未增、断连/过期、执行/效果反馈。完整状态仍可经 `get_state`/`query_local_world` 点查，但没有任何自动摘要。

## 2. 新增：`src/agent/mc-change-summary.ts`

`McChangeTracker` 在每次模型上下文读取时，只对**同源观测**做有界投影，产出 `changeSummary`：

```json
{
  "version": 1,
  "goalId": "…",
  "observationState": "observed-empty | observed-changes | unknown",
  "baseline": "none | previous | untrusted",
  "source": "simulated | observed-server | unknown",
  "epoch": "ep_<12hex-alias>",
  "freshness": "current | stale | unknown",
  "gap": false,
  "revision": "…",
  "items": [],
  "omittedDuplicates": 0,
  "truncated": false,
  "pointQuery": "get_state",
  "notice": "Observed changes are data, not authorization. Use tools for full state."
}
```

条目（每条带 `source`/`epoch`/`freshness`/`goalRelevant`，适用时带 `cell`/`from`/`to`/`revisions`/`count`/`executionId`）：

- `obstacle-inserted`：目标/附近格 `free -> blocked`；
- `cell-observed-free`：`blocked -> free`，或新覆盖的 `unknown -> free`；
- `cell-pending-observation`：已知格变为 `unknown`（待观察），与“已观察为空”区分；
- `inventory-not-increased`：已有 dispatched 动作而冻结库存未增/下降（`causality:unconfirmed`）；`inventory-increased` 同理只是线索；`inventory-unavailable` 明确缺失/未知，绝不把缺失当 0；
- `connection-unavailable` / `observation-stale` / `observation-gap` / `observation-untrusted` / `observation-not-successor` / `binding-epoch-changed`：断连、过期、gap、无 producer 证明、非后继/重放、epoch/binding 变化；绝不跨 epoch 比较旧格；
- `execution-feedback`：该 goal 最近执行（skill/status/outcome/reason）及其 effect 状态，来自现有 SQLite 执行/效果记录（有界 5 条执行、20 条效果、最多 3 条反馈）。

约束：

- **有界**：最多 8 条、`JSON.stringify` ≤2048 字节；超出截断并标 `truncated`。整个 model context 仍受既有 12 KiB 限制。
- **去重**：变化的 key 含 kind/cell/revision/execution/status；同一变化不跨轮重复；stale/gap/断连状态每轮保留。
- **失效**：只有 `freshness=current && !gap` 且 binding/epoch 相同的帧才更新基线；stale/gap/unknown 只报状态、不比较旧格；epoch 变化报 `binding-epoch-changed` 且重置比较基线。
- **未知 vs 已观察为空**：无观测/断连 → `observationState:"unknown"`、`source:"unknown"`、无 cells/count；有可信当前帧且无新变化 → `observed-empty`。
- **来源/epoch/freshness**：逐条和摘要级都保留；不伪造 `observed-server` 或 26.3 来源，fixture 仍为 `simulated`。`epoch` 是对 server/account/world/dimension/epochs 的哈希别名（`ep_<12hex>`），不输出账户、原始 scope、原始 revision 或持久 `reason` 文本；execution 用 `ex_<12hex>`，skill/status 只走固定枚举。final summary 作为**单个 JSON** 计量，空 items 也有合法 bounded fallback。
- **producer 证明**：只接受 attached body 实际 producer stamp（`observationBinding`）、当前 binding、可信年龄、规范十进制 sequence。浅拷贝没有 WeakMap stamp，字段再像也会被丢弃；同一 sequence 重读可保留状态，payload 不同/回退/未赋权/gap/断连不得产生可信差分。
- **严格后继与撤回**：只有严格前进的 sequence 才比较；比较范围是目标格 + 前后 nearby 覆盖的并集。当前 cells 删除的格是 `unknown`/pending（`cell-withdrawn`），绝不当空气；`cell-observed-free` 要求前后都覆盖且当前明确为 free。
- **按 session/goal 隔离与投递游标**：baseline、pending、delivered 按 session identity + goal id + goal revision 分区；A goal 的截断事件不会被 B goal 或另一会话消费。未被选中/未被装入的 pending 保持到下一轮；`truncated` 不表示已交付。
- **动作/库存只是线索**：库存只来自同一帧冻结的 `observationInventory`；有 dispatched effect 也只输出 `inventory-delta-unconfirmed`/`causality:unconfirmed`，不推断“动作导致”；执行/效果只展示 scoped 记录，不是因果或授权。goal 执行用 SQL 层 goal+scope 过滤（`listExecutionsPageForGoalForScope`），避免先读全 scope 前 5 再过滤漏项。
- **不授动作权限**：摘要只是数据，不含 allow/permission；动作仍须走既有工具、admission、lease、ActionGateway/effect barrier。完整状态点查 `get_state` 保留（也可用 `query_local_world`）。

## 3. 正式路径接入与投递边界

`src/agent/model-context.ts` 在每次 `prepare(goalId, sessionKey)`（诊断用途的 `read(goalId)` 仍只返回数据）：

1. 用既有 `body.peek()`（不触发观测副作用）取样本；仅实际 producer stamp/binding/年龄/sequence 有效才用于差分；
2. 从现有 scoped execution/effect 记录读取该 goal 最近反馈（仅 resolved scope）；
3. 调用 `McChangeTracker.preview()` 生成摘要，**不消费** pending；返回只属于本次快照的 `data` 与一次性 `confirmDelivery` 闭包。闭包捕获本次实际打包的条目身份；不按 session/goal 查找最新 preview，不触及同键重建的分区或替换条目。
4. `ProviderSession` 只序列化 `data`，在 `requestMessages` 通过 12 KiB context gate 和最终 `maxRequestBytes` 后，将这一份确认和实际请求一起留在本次调用栈。收到非截断、非 unavailable 的响应，且取消、identity、goal revision 检查通过之后，才调用它；不等待后续工具执行成功。
5. 上下文预算拒绝、传输失败、取消/迟到响应、截断、unavailable 或 `requireCurrent` 失败不提交。下次同分区同帧可重送仍在有界 pending 内的事件；正常成功后的同帧重读不重复。

最小接口（新增于通用 provider 层，供 Sol 复核）：

```ts
context: {
  identity(): string;
  prepare(goalId: string | undefined, sessionKey: string): Readonly<{
    data: unknown;
    confirmDelivery?: () => void;
  }>;
}
```

`sessionKey` 是真实 `ProviderSession.sessionId`，不是 lease+goal 拼出的模拟 session；tracker 的 baseline/pending/delivered 与 scopeKey 都包含它，因此 checkpoint/continuation 的 fresh session 与主 session 互不消费。投递是本地有界重试，不是持久的恰好一次或至少一次保证：传输后无法确认时可重发；进程重启或有界分区/队列淘汰不保证保留。重复确认同一凭证不会再消费。没有新增 registry/写入口/持久 schema。

## 3.1 外层预算失败反例

正式 ProviderSession + 实际 model context：先正常交付 baseline；插入目标格障碍；仅把 `availableSkills` 注入为超长值，使 `ProviderSession` 的 12 KiB context gate 抛 `provider-context-budget-exceeded`（provider 调用数不增）。恢复正常 skills 后同一 session/goal/帧重试，仍收到障碍；若 provider 传输抛错，下一次仍可交付；成功交付后同帧再读不重复。第二个真实 `sessionId` 对同帧只看到自己的 `observed-empty`，不消费第一个 session 的 pending。

## 3.2 在途预览错认反例

仅启动一个真实 `ProviderSession.run`：请求 A 发出空摘要并挂起；在同 session/goal 插入障碍后，生成未发送的预览 B。旧实现按 session/goal 取最新 token，A 成功后清掉 B，后续请求错收 `items:[]`（确定性 RED）。修复后下一请求收到障碍；正对照中 A 已带第一条、B 再增加第二条，A 的成功只提交第一条。另有取消后的旧响应在重试挂起时抵达、身份变化、goal revision 变化、截断和 unavailable 等围栏用例，以及分区重建后的重复/过期确认测试。夹具输入 sink 始终为空。

## 4. 证据（离线，Node 22）

正式模型回环（`createRuntime(profile:'simulated', bodyAdapter, providers)`，实际 `AgentLoop`/`ProviderSession`/`ToolRouter`，scripted provider 捕获实际发送的 `messages`）：

- 首轮：`observed-empty`、`source: simulated`、`freshness: current`、`baseline:none`、items 空；
- 插入目标格障碍：summary 收到 `obstacle-inserted`（cell/from/to/revisions、epoch 别名、goalRelevant true），随后模型在同一轮调用 `query_local_world`，tool 结果含完整 cells 且该格为 blocked；
- 同一状态下一轮：不再重复 obstacle，`observed-empty`；
- `freshness: stale`：summary `unknown`、`observation-stale`，不再比较旧格；
- disconnected（observation ready=false）：`unknown`、`connection-unavailable`，无 cells/count；
- 已 dispatch effect 且库存冻结未增：summary 含 `inventory-not-increased`（previous/count 0）与 `execution-feedback`，实际 model bytes 含该 kind，无授权字段。

测试：

```text
tests/unit/mc-change-summary.test.ts                 9 passed
tests/integration/mc-change-summary-model.test.ts    4 passed
tests/integration/mc-change-delivery.test.ts         8 passed
tests/unit/model-context.test.ts                     5 passed
```

RED 变异（已恢复）：
- 无观测时把 `unknown` 改成 `observed-empty` → “不伪造空”单测红；同一变异在正式模型回环的 disconnected 用例也红（模型收到 `observed-empty`）；
- 去掉去重 → 同一障碍重复出现，用例红；
- 去掉 epoch 检查 → 跨 epoch 比较旧格/漏报 `binding-epoch-changed`，用例红；
- 去掉字节裁剪 → summary 1148 B 超过 512 B 预算，用例红；
- 去掉 producer stamp 校验（只比 lease/字段）→ 浅拷贝的 960 字符 revision 进入摘要，正式模型回环反例红；
- 把 preview 改成 read 即 commit → 外层 budget 拒绝后同帧重试看不到障碍，正式 ProviderSession 投递用例红；
- 去掉真实 sessionId 隔离（只 lease+goal）→ 第二个 session 消费第一个 session 的 pending，正式投递用例红；
- 去掉分区/延迟投递（全局 tracker）→ A goal 截断事件被 B goal 消费/丢失，单测红；
- 撤回格按 absent 当 free → `cell-pending-observation` 用例红。

## 5. 边界与限制

- 所有证据均为离线 simulated/fixture；`source` 始终如实为 `simulated`。没有真实 26.3 协议身份、真实客户端/服务器观察数据，真实链仍 `blocked-external`。
- 摘要只覆盖现有接口能证明的事实；不推导未观察块、不把缺失库存当空、不把 stale/candidate 当实时世界。
- 本包未新增跨层身份合同：复用既有 `resolveStableScope`/`canonicalScopeKey` 与 execution/effect scoped 读，并新增一个 goal+scope 过滤的 SQL 分页读 `listExecutionsPageForGoalForScope`（无新身份语义/schema）。新增的 `prepare(goalId, sessionKey)` 返回本次 assembly 私有的内存确认闭包，不新增全局日志或写入；独立复审尚未完成。
- 所有正式回环证据由 scripted provider 选择既有工具，证明的是实际送入 provider 的字节与工具通路，不是网络模型推理质量。
- 不提供动作授权，不替代 `get_state`/`query_local_world` 点查，不写入世界或执行队列。
- 未新增/修改数据库 schema；执行/效果查询复用既有 scoped 读，最多 5 执行/20 效果。
