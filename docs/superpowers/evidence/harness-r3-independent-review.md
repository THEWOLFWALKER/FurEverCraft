# R3 独立复审：索引绑定与本地披露阻断

独立最终 `done-limited`。Node 22 在可信、不可被其他用户写入的目录中，从 `3cfcdb4` 干净归档仅叠加 R3 源码/测试；`npm run typecheck`、`npm run build`、R3 独立定向 **26/26**。1638 B 上限验证含降级字段和游标的逐页 JSON，顺序无重漏；正式 CLI + 真实回环 503 验证高相关注入、低相关/无关不注入，正常语义和授权对照保留。最初置于世界可写 `/tmp` 的归档被受信祖先规则拒绝；在受信 HOME 目录重跑成功，不放松校验。未运行整仓测试、访问真实模型或启用远端 embedding；Windows 打包未纳入。以下为历史阻断与修复合同。

## 修复冻结复审：fallback 合同仍未满足

Node 22 冻结的 R3 unit+integration 两套 **22/22**；未运行全仓/完整 typecheck、未暂存。原有同 ID 正文摘要、向量快照 generation 和正常语义游标派发前核验已有实现。仍有一个原合同内的确定反例：[degrade](../../../src/harness/core/knowledge-source.ts#L467-L475) 先调用 `search()` 打包，再加 `degraded/reason/retrieval`。独立用五条授权合成词面命中、后端索引明确 unavailable，`limits.maxBytes=1638`：同一 lexical 返回实际 JSON **1637 B**，fallback 实际 JSON **1721 B**，但还宣称限额 1638 B。无需外网或进程竞态。另见[注入阈值](../../../src/harness/core/runtime.ts#L563-L569)：fallback 仍带 `retrieval: hybrid|vector`，从而走语义阈值 0，绕过已配置的 lexical 下限；现有后端故障用例只断言有词面结果，没有自动注入/低相关夹具。

**只退回 fallback 单项：** 在打包时就包含实际返回的 metadata（成功、无结果、过期/不可用），用完整 UTF-8 envelope 度量；可缩页、正确生成继续游标，或第一个命中也放不下时固定拒绝，不可超预算。区分 requested mode 与有效评分类型；真正 lexical-fallback 必须保留 R1/R2 lexical 自动注入 `minScore`，不改真实语义阈值。加固定 byte 边界的单测与授权环回自动注入故障测试：低相关或无关不注入，高于词面阈值正常注入，主动检索保持可用；若首屏因降级元数据缩页，沿返回游标逐页读取，逐页实际 JSON 不超预算，合并后顺序正确、不重复、不丢授权条目。不要靠删授权 provenance 或省略真实字段掩盖；继续保持撤权/到期无 fallback 正文。下文原阻断留作历史，非扩范围。

## A. 同 ID 的旧向量仍能进入已编辑语料

[loadVectorIndex](../../../src/harness/knowledge/vector-index.ts#L85-L98) 只绑定 corpus/workspace/version/namespace、模型指纹和 id 集合。实际独立 Node probe：写受信合成索引 `[entry → [1,0]]`，原 corpus 通过；换 id 拒绝；只将 `entry.text` 从 `old corpus content` 改为 `completely changed corpus content`、其它不变仍 **ok**。[semantic cursor](../../../src/harness/core/knowledge-source.ts#L467-L476) 同样未绑定具体 corpus 内容/索引代，而且在验证 cursor 前已发送查询。

**通过条件：** 预构建和现场索引都绑定规范化的已授权分区内容摘要（至少精确 embedding 输入；也绑定影响排名/返回的内容、版本/范围及有效索引快照）。同 id 改文本、改变已授权排名数据或替换索引快照须拒绝陈旧索引/游标，不发无效页的 embedding 请求；重复 id 不能按 Map 默默覆盖。原样索引以及不改变已授权分区的私有行变化为正例；范围、版本、模型错配及重复、缺失、多余 ID 为负例。使用稳定错误、用户可辨状态，不能静默使用旧向量。

## B. 第一轮 grant 与每次本地 embedding/回传之间有异步授权缺口

[searchSemantic](../../../src/harness/core/knowledge-source.ts#L410-L465) 只在第一处验证 corpus 到期，随后 `await` 构建，再无条件送出 query，收到迟到结果也继续排名。[runtime](../../../src/harness/core/runtime.ts#L536-L572) 仅在 tool 前后检查 abort，不把取消传进搜索、建索引批次和本地 HTTP。自动注入在第一个 chat `complete()` 的完整 scope/expiry 检查之前开始，只有静态 categories 可见，不足以验证当前 workspace/session/grant。后续 chat 拒绝不收回之前送给 embedding 的数据。Loopback、独立本地许可和显式配置是必要条件，不替代当前操作授权。

**实测**：真实 `LocalLoopbackEmbeddingProvider` 指向本次回环 HTTP fixture；有效的单行 corpus 在构建第一批回环实收 `{"input":["BUILD_SYNTHETIC"]}` 后，由受控时钟把 corpus 推到确切到期边界；fixture 放行原批次响应。此后端点仍收到新的 `{"input":["QUERY_AFTER_EXPIRY"]}`，`searchSemantic` 最终仍 **status: ok**，同一 source 的 `available()` 已为 false。无外网，无同 UID 篡改，无云端模型；该见证直接覆盖真实 embedding 字节，不冒称正式 CLI 热改 grant。

**通过条件：** 初次自动注入前验证匹配当前 scope/session/授权/期限；每个实际 query/build batch 发出前重验（缓存、共同构建等待也不得扩大前一次操作 authority），取消信号下传；等待响应、等待索引后，要在派发下一批、发布索引、使用/返回内容和构造 chat transport 前重验。撤销、到期/owner/goal 无效后，不再发新批次或查询，迟到响应不消费、不缓存可披露结果；已发送的请求不能撤回，不虚报。权限失效不能触发有正文的 lexical fallback；真正后端故障的 fallback 保持 R1/R2 scope、低相关阈值、派生历史披露和完整序列化预算（包含 added fallback 字段）。固定回环 fixture 覆盖预构建查询、真实构建的授权行且无私有哨兵、默认零、错 session/过期静态 CLI 零 embedding、批间失效/迟到与 first query，外加 redirect 不到第二回环、限额/维度及授权降级正例。禁止真实 API、模型下载和 Windows smoke 合入本包。
