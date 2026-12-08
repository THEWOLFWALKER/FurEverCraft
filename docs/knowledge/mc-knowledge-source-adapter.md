# MC 只读知识源适配器：索引冻结包

本包只包含 MC 专属适配器、测试与文档。独立验收以[冻结计划](../superpowers/plans/2026-12-08-mc-knowledge-index-freeze.md)和[独立复审](../superpowers/evidence/mc-knowledge-source-adapter-review.md)为准。集成状态见[共享进度](../../PROGRESS.md)，本线不接 Harness B0、模型、真实游戏或运行时数据库。

## 受信导入、准备与发布

[示例](../../src/bridge/minecraft/knowledge/example.ts)的真实调用顺序：

1. 用既有 `importMcmetaDirectory` 离线校验预期文件 SHA-256、解析 JSON、生成带来源的 facts。任何对应清单的文件丢失、改动或解析失败即拒绝，不进入发布。
2. 用 `knowledgeReleaseFromImport` 得到成功导入的 release。受信主机按已绑定 scope 调 `host.prepareIndex({ release, scope, namespaces })`。参数只能来自受信主机，不接受 query/payload 触发。只向查询对象传 `host.corpus`，不传准备器、导入器或 `KnowledgeService`。
3. [准备器](../../src/bridge/minecraft/knowledge/knowledge-service-corpus.ts)先按数组长度预检，逐条计量并复制原始导入产物；每条冻结快照供 [身份分区构建](../../src/bridge/minecraft/knowledge/scoped-index.ts)和现有 `KnowledgeService.publish(snapshot, false)` 验证使用。先完成所有指定 namespace 分区和 metadata，再过 core 发布门，最后一次交换整个视图；索引失败、输入过额、迭代中断、短迭代、来源完整性失败或 core 发布拒绝都不会替换已就绪视图，也不会暴露新索引前缀。示例如需激活现有 service，则在准备完成之后显式 `activate`。
4. 只读口的 `inspectRelease` / `openIndex` 只查 ready map；`listReleases` 枚举当前就绪 release 元数据。构造、授权、检索、分页、点读、续读均不调用 `getRelease`、不复制/排序全 release、不回源、不做懒建或命中续命。冷、未准备 scope/namespace、已淘汰、未知 release 都稳定拒绝 `mc-knowledge-index-not-ready`，不带 release ID。准备成功才更新 FIFO；可显式 `evictIndex({ releaseId, scope })`，查询不会重建。仅相同的已授权分区重建可恢复旧游标。

| 准备期资源 | 默认值及硬上限（可调低） |
| --- | ---: |
| 原始 fact 数（在读取第一条之前预检） | 20,000 |
| 原始输入计量（UTF-8 字符串及键，另计结构） | 16 MiB / build |
| 单 fact 计量（含元数据） | 64 KiB |
| 输入节点 / 最大嵌套深度 | 500,000 / 48 |
| 授权 ID 槽数 | 20,000 / namespace |
| 索引 staging 计量（槽开销、ID、序列/查找引用、UTF-16 内容预留） | 16 MiB / view |
| 已就绪 `(release, scope)` 视图 | 4；准备中最多另一个 staging view |

上限是应用层资源计量，不是 V8 RSS 的字节级承诺。尤其 `KnowledgeService` 自有发布历史及其验证用复制属于 core，视图淘汰不会删除历史；示例使用临时内存 service，不开放通用存量/SQLite release 反向导入。可信导入器自身的文件读入预算独立于上表。超额时整个准备失败，不以截断伪装成功。

## 查询合同

- **授权**：每次 search/read 先走 `authorize()`，从受信绑定状态 `state: 'bound'` 取身份，规范化四个短标量 scope 字段并校验 HMAC witness。形状正确不是授权；参数中夹带 scope 被忽略。缺授权/伪 witness 不碰 corpus。独立 scope 不能复用游标。
- **身份槽**：在可信构建时先过滤 scope、namespace、source/sourceVersion、完整性、`verified↔rule`、predicate/subject 和 value，再按 `(namespace,id)` 归并。`undefined` 表示未知、与不存在/越权同样 `not_found`；显式 `null` 可读。完全相同的同 ID 只有一槽并附 `duplicates`；不同 ID 即使内容相同仍是独立条目。同 ID 的公开事实存在矛盾时整槽成为 conflict，不保留代表值。检索扫描到冲突槽（即使 query 只会匹配某一候选或不匹配候选）及点查该 ID 都拒绝 `mc-knowledge-ambiguous-id`。外 scope 不参与冲突或承载其游标。【既有 `KnowledgeService.publish` 仍拒绝 raw 重复 ID；冲突证明来自独立的 neutral 构建端口。】
- **分页**：`page({ position,limit })` 返回严格递增的完整身份槽（内部单页最多 64），`lookup(id)` 只返回一槽或缺失；无进展、页超限、乱序/重复、错误 continuation 拒绝为 corpus 合同违规。默认 `maxScanEntriesPerPage=200`、硬上限 500，达到预算继续从同一授权边界，不报告完整总数。`completeScan` 表示本次扫描到已知分区末端（与是否还有未打包 hit 不同）；`totalMatches` 仅当本次自起点完整扫描时出现。默认 namespace 是 `rule`；`reference` 是来源类别，不是 namespace。
- **游标与响应预算**：`mc2.` 游标固定 59 ASCII 字节：1 B namespace 序号、8 B 下一授权槽位置（read 为正文 UTF-8 字节偏移）及 32 B HMAC，经 base64url 编码，不带原始 ID。验证严格长度、规范编码、域分隔的 HMAC 和位置边界；绑定 release/版本、scope、namespace 集合、query 及可见分区 generation，read 还绑定 ID、事实版本与正文摘要。旧 `mc1.` 稳定拒绝，重新起读即可；不扩大 4096 B 游标输入上限。generation 仅由有序可见身份槽摘要得到；不同分区内容下旧游标拒绝，不静默跳项。search 的完整 `JSON.stringify` UTF-8 默认 4096 B（2048–16384）；首 hit 不能放下即稳定失败。read 的 chunk 默认 2048 B、硬上限 8192 B，请求只能收紧，小于 4 B 拒绝；完整响应默认上限 16 KiB（包括 `not_found`）。偏移按 UTF-8 字节向下对齐，续读校验实际正文长度而非 core 查询行号上限。事实的 `source`/`version` 与 release 版本分列；候选继承保持降级。结果无排除计数、全局偏移、scopeKey 或 witness。
- **能力**：只读 lexical search/point read，`authority: declared-knowledge`；没有 semantic/vector、实时世界观测或 Harness registry 接线。

## Provenance / 许可

[既有工作区材料](README.md)不变：`misode/mcmeta` commit `538b2b167248c648b2198f2c0d56eced10dfc0cf`，资料描述 30 项；本地适用清单 **18 个**全部验 SHA，导出 **3332 facts**，包含 11 条 required tag reference 和 1 条 predicate reference 的覆盖缺口诊断。它是固定的研究子集，不是新故障被部分接受，也不是完整 26.3 声明。许可证和源文件再分发权没有审完：只在本地消费，不下载、不联网、不分发新增/未审数据。测试另有 `synthetic-contract` 夹具，从不当作真实版本证明。

## 冻结证据

见[实现验证记录](../superpowers/evidence/mc-knowledge-index-freeze-implementation.md)。适配器离线合同可验证；已有 26.3 子集属于 `done-limited`，仅限上述本地声明范围。完整版本数据、权利审查及发布为 `blocked-external`；Harness、向量/语义检索为 `not-done`；最终[独立复审](../superpowers/evidence/mc-knowledge-source-adapter-review.md)为 `done-limited`，不扩展上述范围。
