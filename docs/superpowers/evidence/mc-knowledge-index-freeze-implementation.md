# MC 知识分区索引 · 实现冻结证据

此为作者证据，独立验收仍为 `not-done`。基于工作区 `bb58d81` 的在途 MC 文件执行[冻结计划](../plans/2026-12-08-mc-knowledge-index-freeze.md)。未暂存、提交、改 Harness B0/共享 PROGRESS、下载、外联或分发源材料。`KnowledgeService` / importer / core 校验未修改。

## R3：定长、认证的续读位置

- RED（Node 22.23.4 / ABI 127）：用真实 `KnowledgeService.publish` 校验、以本地导入来源衍生两条合成 facts，1 槽搜索的首 ID 为 800 个 `U+0001` 时抛 `mc-knowledge-cursor-too-large`。同样 800 B 的 ASCII 对照搜索游标 1192 B，2048 B emoji 对照为 2856 B（旧 read 游标 116 B）。这些合成 ID 不冒充导入事实。
- 实现：[`mc2.` 游标](../../../src/bridge/minecraft/knowledge/knowledge-source.ts)固定 **59 ASCII B**，宽度为 1 B 分区序号 + 8 B 下一可见槽位置（read 用 UTF-8 偏移）+ 32 B HMAC；不嵌原始 ID。HMAC 分隔 search/read/witness，绑定 release/version、scope、namespace、generation、query 或事实 ID/version/digest；校验规范编码、认证和位置，不允许旧 token 默默跳项。分区按位置直取有界窗口，不追加查询期全扫描、拷贝或排序；软硬 wire caps 均未扩大。
- R3 用例包含 800 B ASCII／800 B JSON 转义控制字符／2048 B emoji／2048 B 最大转义控制字符的真实 service 正例；scan=1 两页无重复或丢失；独立哈希验证逐块复原，篡改位置、混用 read/search、跨 scope/namespace/changed generation 拒绝，等价重建可续。额外用例覆盖响应预算裁切跨 namespace、无命中页已耗尽分区仍可正确推进。

- GREEN：Node **22.23.4 / ABI 127**，相同五套单 worker 定向 **74/74**（neutral 28 / 真实 service 集成 16 / 既有 knowledge 30）；`npm run typecheck`、`npm run build`、构建后示例和 `git diff --check` 均退出 0。示例新 envelope **1163 / 4096 B**；续读仍 6 chunks / 324 B。全仓非本线失败见下，不扩包重跑或修复。

## R2 红 / 绿（历史）

- 基线：已安装 `v22.23.4` / Node modules ABI **127**，五套原有定向用例 **53/53**，原复审批出的错误并未被旧绿测覆盖。
- RED：新增真实 service 冷查询期待 `mc-knowledge-index-not-ready`，旧版返回带请求 ID 的 release-unavailable；neutral 重复 ID 在扫描 1、首个 64 项内部页的末槽、跨 64 后的首槽都未拒绝，原子容量边界曾给出唯一值；完全相同 ID 跨页的 `duplicates` 报 1 而非 2。另复现了错误 continuation 未拒绝、同版本内容变化后旧 cursor 未拒绝、`not_found` envelope 超额、read 产生自身不能接受的 >10000 字节 offset、非标量 scope 触及 corpus、私有来源元数据改变游标、单 fact 缺限、外 realm plain data 误拒。
- GREEN：相同 Node 和单 worker，**5 files / 68 tests**：MC neutral 26、实际导入 12、已有 knowledge 30。`npm run typecheck`、`npm run build`、构建后 `node dist/bridge/minecraft/knowledge/example.js` 及 `git diff --check` 均退出 0；`better-sqlite3` ABI 127 打开内存库并执行 `SELECT 1`。附加 VM worker 的实际导入 suite **12/12**。
- 全仓附加运行在修正 cross-realm plain data 前完成，**不是绿**：该轮 9 个 MC 失败复现到外 realm prototype；修复后上面实际导入 suite 在普通与 VM worker 均绿。另见范围外 `s04-action-gateway` 超时测试 (`effects=[]`，期待 `may-have-dispatched`，另跑也复现) 和在途 `harness-isolation-doctor` 失败；全仓未在最终快照重跑。本包不修或推断其根因。

## 独立计数见证

[实际 18 文件导入 + KnowledgeService 测试](../../../tests/integration/mc-knowledge-source-imported.test.ts#L68)不以适配器自报字段为准：真实 service 的 `getRelease`／`publish` spy，原始 facts iterator 独立计数，且对产出的真实分区独立包装 page / 实际返回的槽数 / lookup。

| 阶段 | 累计 getRelease / counted facts / publish | 累计 page / slots / lookup |
| --- | ---: | ---: |
| 创建 host / source、冷 search / read、inspect | 0 / 0 / 0 | 0 / 0 / 0 |
| 可信准备（rule + example 原子视图） | 0 / 3332 / 1 | 0 / 0 / 0 |
| 1 槽首次 search | 0 / 3332 / 1 | 1 / 1 / 0 |
| 持 search cursor 下页 | 0 / 3332 / 1 | 2 / 2 / 0 |
| 首次点读 | 0 / 3332 / 1 | 2 / 2 / 1 |
| 持 read cursor 续读 | 0 / 3332 / 1 | 2 / 2 / 2 |
| 未准备的其他 scope search/read | 0 / 3332 / 1 | 2 / 2 / 2 |

另用真实 release（此两次输入使用未包装 iterator），显式准备另一 scope 以驱逐旧视图、再为旧 scope 重建完全等价分区：累计 service publish 分别为 2 和 3，getRelease 仍为 0。驱逐后旧 search/read cursor 都稳定拒绝；等价重建续读与原结果相同；显式驱逐重建视图后 query 不触发服务工作。授权伪造时 inspect/open 均 0。事实数组长度超过配额时先于第一个事实读取；带哨兵迭代器的总输入及索引小预算路径最多读取一条，故障或迭代不完整都不会发布。旧已有视图在失败时保留。计数只覆盖实际 host/corpus 上述边界，不冒充 service 内部 `structuredClone` 未发生：成功准备时现有 service 可对已计量冻结快照验证/复制，查询端没有 service 引用。

## 复审着力点

- [可信 staging / 发布](../../../src/bridge/minecraft/knowledge/knowledge-service-corpus.ts)，[中性身份槽](../../../src/bridge/minecraft/knowledge/scoped-index.ts)，[只读消费端](../../../src/bridge/minecraft/knowledge/knowledge-source.ts)，[接线示例](../../../src/bridge/minecraft/knowledge/example.ts)，[neutral 与预算测试](../../../tests/unit/mc-knowledge-source.test.ts)，[导入与计数测试](../../../tests/integration/mc-knowledge-source-imported.test.ts)。全部还在工作区，普通 `git diff` 不包含这些新文件。
- 示例 release `cc2edaea432c2fa0a39ae3963276209e31e2a449daea6133029da84108ef3df9`，源 commit `538b2b167248c648b2198f2c0d56eced10dfc0cf`，版本 `26.3`，既有 30 项描述中的 18 文件、3332 facts。例程搜索完整 envelope 1318 / 4096 B；读 6 chunks、324 B、续读与摘要校验成功；只记录统计不附数据负载。
- `done-limited`：本地固定来源子集及声明知识能力，不代表完整 26.3 兼容或发布许可。完整来源/权利审查 `blocked-external`；独立复审 `not-done`。限制和计量定义见[模块合同](../../knowledge/mc-knowledge-source-adapter.md)。
