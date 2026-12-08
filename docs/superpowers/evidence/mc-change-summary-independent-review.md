# MC 感知摘要独立复审

`not-done`，不整合，基线 `352cea0`。仅合成模拟。干净基线叠 4 个候选文件，Node22 full typecheck 通过，定向 9/9；原 fixture 由脚本按障碍分支调用 `query_local_world`，实际返回 blocked，证明点查通路而非模型质量。以下独立反例以隔离树/构建产物复现，未改产品、暂存或推送，无 Windows/真实游戏。

1. **模型接受了没有 producer 授权的观测，且最终字节越限。** 在原正式 `createRuntime → AgentLoop → ProviderSession` 夹具先读已注册的模拟帧，随后让同一 body 的 `peek()` 返回其浅拷贝（仅复制字段，不具 WeakMap stamp），复用同一 scope/epoch，塞入非规范 `revision`（960 个三字节字符）及空 cells。真正送入 scripted provider 的 `changeSummary` 是 `source:simulated, observationState:observed-empty`，实际 **3303 B**，上限 2048；不是网络模型推理。独立 tracker 还接受现有格 `free→blocked` 的 **`1→1`** revision 差分。[context](../../../src/agent/model-context.ts#L33-L54) 只比较 lease 字串；[tracker](../../../src/agent/mc-change-summary.ts#L172-L195) 只信字段；[现成 authority](../../../src/motor/observation-authority.ts#L67-L90) 能检查实际 producer/binding/年龄，且该模块另有规范序列。最终 [packer](../../../src/agent/mc-change-summary.ts#L291-L315) items 减至 0 即停，从不约束固定字段。
2. **内部范围标识已实际出现在模型输入里。** 同一正式夹具的第一条模型 system JSON `changeSummary.epoch` 实收 `mc-feedback-fixture|fixture-account|world-1|overworld|epoch-1|body-1`；[拼接](../../../src/agent/mc-change-summary.ts#L88-L96) 明文新增 server/account/world。另将持久执行 `reason` 当字符串向模型输出，仅通用 redact/长度，不是稳定的公共 reason code；应留本地诊断，除非严格 allowlist。只保留不泄漏身份的 epoch 别名和枚举，不把 raw scope/错误放到当前摘要或普通 observation 新增字段。
3. **撤回、跨目标与截断丢事件。** 独立 tracker：当前 nearby `blocked` 在下一前进帧从 cells 删除，返回 `observed-empty`，没有 `cell-pending-observation`；[候选只扫当前和 effect targets](../../../src/agent/mc-change-summary.ts#L230-L240)。在 A 先观察两格 free，再 B 同次两格 blocked、`maxItems:1`：B 用 A 的 `baseline:previous`，首包 truncated；B 再读同一帧给 8 条却无剩余，两条都已记 seen/推进 baseline。[tracker 是 provider 单例](../../../src/agent/model-context.ts#L29)，[标记早于打包](../../../src/agent/mc-change-summary.ts#L181-L192)。库存也把任意 scope 最新分页内旧 goal 动作与当前帧相联：未检查 dispatch 与前后帧序，不挂 execution/观察标识；key 不含 count/frames/event，第二次相同 kind 会被吞，甚至 `may-have-dispatched` 被措辞为 `after-action`。查询全 scope 前 5 再按 goal 过滤容易漏本目标记录，效果同理。没有发现新增动作入口，但绝不能从同时出现推断因果或权限。

## 冻结修复复审：打包不是投递

独立干净 `352cea0` 叠冻结 5 文件，在正式 `createRuntime → AgentLoop → ProviderSession` 加同一模拟 goal 的阻断见证，原 **12/12** 及独立见证均通过其各自断言。先让 provider 收到 baseline；插入目标格障碍；仅对该轮注入一个过长的外层 `availableSkills` 夹具值，使 `ProviderSession` 的 12 KiB context gate 固定拒绝请求（`provider-context-budget-exceeded`，provider 调用仍为 1）。恢复正常 skills，用同一个 goal/同一帧再次调用，provider 调用达 2，但障碍事件**完全消失**。这个合成值仅触发既有 gate，不作为产品数据泄漏结论；无模型 API 或网络。

根因：[tracker](../../../src/agent/mc-change-summary.ts#L411-L420) 在形成摘要即移出 pending；[ProviderSession](../../../src/providers/session.ts#L143-L168) 此后还会拒绝最终 context/请求预算，并直到[传输边界](../../../src/providers/session.ts#L206-L218)才调用 provider；因此未传输的事件被永久当成已送。隔离另有明确接线缺口：[摘要 key](../../../src/agent/model-context.ts#L83-L90) 只有 lease+goal+version，而 [freshSession](../../../src/agent/router.ts#L816-L826) 把同一个 context tracker 共享给 checkpoint/continuation 的不同 ProviderSession；真实 sessionId 没传。已核对 summary alias 和外层：现有 dimension/connectionEpoch/bodyEpoch 是原有独立字段；无 stamp 的新数据在 body peek 分支不会通过外层 observation；不把旧字段当成本次新增泄漏。

修复组只限投递：给 context 传真实会话隔离键，并在最终模型消息预算、scope、取消都通过后的实际提交点确认事件；预传输失败不消费，下一次仍可发送，之后不重复。对传输后失败的重复风险明确约定（尤其取消/无确认），用受控 provider 阻断测试，不靠 `summarize()` 单测证明发生了发送。保留其他已修边界。未暂存、未推送。

## 后续主写复现（独立复审待完成）

Node 22.23.4 / ABI 127，正式 `ProviderSession` 单个在途 run：A 实际发出空 items；在同 session/goal 创建含障碍的未发送 B；A 成功后旧实现确认 B，下一真实请求收到 `[]`。同一脚本复现截断响应也会消费 pending。修复后确认闭包随 A 持有，未发送 B 无法接管；正对照 A 发第一条、B 含两条时，下一请求只发第二条。另验证取消后迟到响应、身份/goal revision、unavailable、预算/传输失败重试、重复/淘汰凭证和输入 sink 为空。此节为主写证据，不替代独立复审；详见[投递边界与证据](../../minecraft/mc-change-summary.md#32-在途预览错认反例)。

## 独立终审：按实际请求确认

`done-limited`，基线 `352cea06c0d06b78a844a176dcab628c8a112c3b`。独立在 `git archive` 隔离树仅叠冻结 9 路径，Node 22.23.4 全量 TypeScript 检查和构建退出 0，单 worker 定向 46/46：摘要单测 9、正式模型回环 4、投递 8、跨进程 checkpoint 25。冻结路径逐项 SHA-256 前后一致，与作者的有序九路径 SHA-256 清单摘要 `db875dc0dd1357bc3e37fe2f88225ebd7e1537c1fc217d4792e93ed616f8d62f` 对齐；该摘要对应追加本节之前的快照。

此前独立反例中，A 已发空摘要，B 只预览未发送，A 成功却误确认 B；下一实际请求不见障碍。新版凭证随请求持有，确认依据所发送的条目对象而非会话中的最新 preview；A/B 部分重叠时只确认 A 实际携带的条目。预算/传输失败、取消及迟到响应、身份/目标修订冲突、截断及 unavailable 不确认；恢复原分区可重试，成功后同帧不重复。续轮/重建创建独立 `ProviderSession`，跨进程 fixture 仍未重新派发已确认动作。

另记作者在同一基线、相同九路径冻结摘要的**共享工作树**运行 Node 22 单 worker 全套离线，退出 0：139 文件、1253 通过、14 个 Windows 条件跳过。这不是独立 MC-only 全套结果，也不构成 Windows、真实 26.3 游戏或外部模型证据。

## 通过合同

- 正式 context 对 attached body 的 producer stamp、active binding、同 epoch、可信年龄、时钟与规范前进序号校验；同帧重读可留状态，内容异于同一序号、回退、未赋权、断开/gap 不作可信差分；无观测或撤回只为 unknown/pending，不为自由/空气。已知前后覆盖并含真 free 才能报解除。避免接受字串自述的绑定。
- 包含 metadata、notice、revision 及全 JSON wire UTF-8 计量，空 items 仍对 hard cap 有合法 bounded fallback；实际 provider bytes 证 raw scope/异常哨兵不外发。保留既有授权的 `get_state` / `query_local_world` 全量点查和独立权控。
- 基线/可见事件账本按正式 session/goal revision/producer scope 隔离；只确认已装入并交付的条目，未交付重要事件可续读/继续呈现，不能把跨 goal 或失败/取消的请求算作已消费；需有并发及紧预算正负对照。库存仅给前进且 frame-bound 的已知读取；有独立 effect 才显示 scoped 记录，明确只是相关线索、不可由派发推因果。涵盖同一计数变化两轮/第二个 execution，以及旧 effect 不为新动作。模型看摘要后点查的证据仍标脚本，非实机/模型质量。
