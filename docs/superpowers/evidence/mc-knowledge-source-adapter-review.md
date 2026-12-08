# MC 知识源 adapter · 独立复审

`not-done`，冻结包暂不合并。Node 22.23.4 / ABI 127 独立运行两份定向套件 **19/19**；下列是现有绿测未覆盖的缺陷。另对已构建模块用合成 corpus 运行独立探针：仅加一条外 scope 同 ID，公开 search 对象由相等合同变为不相等，read 从 entry 变为 `mc-knowledge-duplicate-id`；缺值 read 返回 `"null"`；设预算 2048 B 的 emoji 页实际 JSON **2602 B** 而报告 **1749 B**；20 条迭代器每次实际访问 20，即使设置 scan=2 且报告 scanned=2（两次合计 40）。未读外部目录、未运行游戏、未访问远端模型。

## 最终独立验收 `done-limited`：固定 59 B 认证游标

Node22.23.4 独立两次定向共 **26** 个用例通过，包含现有游标/预算和真实 service 长 ID 矩阵：800 B ASCII、800 B 转义控制字符、2048 B emoji、2048 B 转义控制字符。search 页 1 / 页 2 各返回正确 ID，无重无漏，search/read 续页均 59 ASCII B，读分块重组和 SHA 一致。源码使用已就绪不可变视图中的槽位置/UTF-8 字节偏移，不携带原 ID；HMAC 按用途分隔并绑定 scope、release/版本、namespace、generation 与请求相关状态。测试中篡改、跨 view、跨用途拒绝，同代等价重建可继续；也跑了真实冷查询、无前缀发布及不可变快照。作者冻结 74/74 和 build/typecheck 见[证据](mc-knowledge-index-freeze-implementation.md)，非最终全仓运行。仅本地既有研究子集，不含生产注册、Harness、向量或外联。

## R3 冻结复验：单项游标阻断（修复前历史）

Node22 / ABI127 独立 **68/68**。R2 实际冷查询不再构建，旧准备失败时保留；只读查找使用整槽；实际 18 文件导入及外 realm fixture 绿。另一个独立定向探针复现了最后一项：从真实离线导入取 source/全局 rule，构造两个可正常通过 `KnowledgeService.publish` 的合成条目，第一页 ID 是 800 个 `U+0001`，下一条 ID 为 `z`；配置 `maxScanEntriesPerPage:1` 和完整响应 16 KiB。准备成功，随后点读第一页 ID 得 `entry`；搜索第一屏却抛 `mc-knowledge-cursor-too-large`，无法读取第二屏。正常对照仅把首 ID 改为 800 个 ASCII `a`，两页各成功返回 1 条。两种 ID 都仅 800 UTF-8 字节，符合 2048 B ID 边界。根因是 [encodeCursor](../../../src/bridge/minecraft/knowledge/knowledge-source.ts#L433-L436) 对整个 JSON 做 base64url，原始 ID 在 JSON 转义膨胀后超过 4096 B token 上限。

仅修本项：采用在已授权不可变分区、generation、release/version、scope 和查询绑定内的定长位置或定长槽标识，认证/严格校验位置和续页语义，不把原始 ID 嵌入公开 token。首选内部固定位置；必须保留同一合法 ID 可索引可点读，不允许禁掉控制字符、不允许跳条或放大预算蒙混。将上述真实服务正/负对照固化，连同原四类边界复核：扫描预算用尽、响应预算裁切、跨 namespace、不同/重建 generation 的拒绝或等价续读。常规 ASCII、2048 B 多字节、JSON 转义扩张都需正确不重不漏。

全仓状态不是绿：执行作者旧轮次的 9 个适配器 cross-realm 失败，最终作者 VM 定向 12/12（独立 68/68 含外 realm 用例）；未重跑全仓。用 `git archive bb58d815c6e4a85ba27927bb89e0feff4acce55b` 隔离的无 MC adapter 基线，在相同 Node22 独立复现 [S04 `effects=[]`](../../../tests/unit/s04-action-gateway.test.ts#L137)，该 1/12 失败并非适配器引入。在途 Harness B0 doctor 不属此包，作者报告有失败、未在本包确认其原因；不声称联合绿或修过。仍 `not-done`，只交回此游标项，不暂存。

## R2 冻结复验：实际查询仍无界，ID 可跨页拆分

独立 Node 22.23.4 / ABI 127：适配器 23/23、既有知识 30/30。另用实际离线 importer + `KnowledgeService`，对 `getRelease` 及规则迭代器计数：构造 corpus 后 `[copies,visited]=[0,0]`，`maxScanEntriesPerPage:1` 的第一次搜索后是 `[1,3332]`。真实路径先从 `inspectRelease` 复制全 release，再从 `openIndex` 懒建 partition（全规则，先排序才裁切）；warm-cache 测试只能证明同一缓存键复用，不能证明查询有界，淘汰后会重建。

库本身正确拒绝重复输入 ID，因此第二个独立探针走 neutral corpus：同 namespace 同 id 有不同内容两行，预算 1，按生产端相同的 `afterId` 排序语义。搜索第一页返回 `[same]`，续页为 `[]`、`completeScan:true`、`totalMatches:0`，而点查 `mc-knowledge-ambiguous-id`。切片保留同 ID 第一行后还可能把歧义点查错误变唯一；不可在已截断桶判定唯一。

仍 `not-done`，**不接受、不暂存**。按[单包任务书](../plans/2026-12-08-mc-knowledge-index-freeze.md)由另 Sol 主写，独立 reviewer 验证。

## 首轮：一次修复交回原 Flash（历史）

1. **同一可见视图不可受私有行影响。** [search](../../../src/bridge/minecraft/knowledge/knowledge-source.ts#L431-L459) 授权来自每次可信装配调用的 scope 回调，并已按 namespace/来源状态过滤后才打分，但把越权/不适用统计直接回传。禁止泄漏排除数、全局索引偏移/水位、全库 hit counts；外部版面/计数/page token 只由当前可见数据与合同决定。例子合成 scope 只授离线全局数据；业务接线必须由已绑定 resolved game scope 提供，不允许来自 query/payload，不把 `resolveKnowledgeScope` 的形状校验当动作授权。旧游标不得跨 scope/release/namespace/query；限制原始 token 长度再解码，严格格式，游标推进只用 scoped 序列，避免越权影响页边界；将指纹定义为绑定查询状态而非授权本身。用相同 visible data、增删打乱私有/失效行的两个 corpus，深比较**全部**公开字段（包括计数、分页、read、碰撞、No Match、cursor），不是只比较 hits。
2. **按已授权 ID / 来源查找。** [read](../../../src/bridge/minecraft/knowledge/knowledge-source.ts#L553-L577) 目前先在全库统计 ID 再看 scope，且不检查 undefined；固定缺失/未知/外 scope 是相同 `not_found`，显式 JSON null 保持可读。先检查 `release+namespace+scope+source version/integrity/visibility` 再决定同 ID 冲突；在可见集合内不同事实同 ID 或 sourceId 同版本的冲突必须以稳定码拒绝，而非按 Map 最后写入或任意一条返回。重复判等应包含谓词、subject、适用性和来源版本，不能仅凭 value 相同把两个独立条目并掉。version/offset/digest 对应同一可见条目的不可变内容，不允许从错 release、namespace、source version 或旧视图继续；测试反序、同值不同 subject、同 ID 跨 scope 与 scope 内不同内容、失效 source + 正常 source 并存。
3. **预算量真实 envelope。** [search packing](../../../src/bridge/minecraft/knowledge/knowledge-source.ts#L496-L549) 不计字段、转义、数组、token、limits/counters 自身。量 `Buffer.byteLength(JSON.stringify(result),'utf8')`，将完整序列化结果（含预算字段数字位宽）限定在明示预算内；固定头部和首个 hit 放不下走稳定 bounded 错误，不传非法字段原文或卡死。若 read `maxBytes` 是 chunk payload 合同，须另设完整响应上限，不得把 payload 上限冒充传输上限；小于首个 Unicode 标量时拒绝或明确可接受的最小值，而不是 [静默溢出](../../../src/bridge/minecraft/knowledge/knowledge-source.ts#L380-L389)。配置上限不可由 `read.maxBytes` 参数放宽。用 UTF-8 CJK/emoji、JSON 转义字符、长元信息、页 cursor 和逐块 offset 独立复原 byte/hash；验证始终有进展或明确拒绝。
4. **访问上限不是对已收集 array 切片。** 改 `McKnowledgeCorpus` 为 scope/release/namespace 明确绑定的有界 iterator/page + lookup（或已在可信 ingest 一次构建并固定空间预算的 scoped index）；query path 不得把全库先 map/filter/sort 或每次 `KnowledgeService.getRelease` 复制为全量快照。预算约束实际访问的条目以及大值处理（byte limits、索引页输出或已验证有限源），达到上限无法证明查完时 `completeScan:false`，恢复从同一可见游标边界，不伪称 `totalMatches` 全库精确。超出前缀可达性应以 scoped 分页契约明确。测试用能计数/超过上限即抛的 iterator 和大量低 ID 外 scope 哨兵，独立断言真正访问次数以及只读 lookup 不扫全库，完整/有截断两种都检验；不能只断言 adapter 自报 scanned。
5. **继续用现有导入权威，不扩大许可。** 示例以现有 importer 校文件 SHA 和 JSON、拒绝失败 release，记录 manifest 的实际适用集（18 个子集文件/3332 facts，不伪称 30 全部已导入、不声称 26.3 完整）。保留缺失/改动文件的拒绝测试和候选继承降级；缺可信 source/release 元数据不默升 verified。源材料仅用已存在的固定证据，保留 [上游许可/分发边界](../../knowledge/README.md#L13)，不下载、不分发新增游戏资产。没有 Harness registry 接线、向量或实时世界权限；确保这些不出现在 capabilities 的已实现面。

原 Flash 保持文件范围，先补真实 RED 再实现和回给非作者 Sol；不要并入在途 Harness 或默认模型路径。不写共享 PROGRESS 的完成条目。
