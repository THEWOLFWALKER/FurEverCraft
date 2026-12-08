# 可选 Minecraft 声明知识适配器（Harness）

基线 `6fb99fe`（R1/R2/R3 已并入）。本包把已验收的 MC 只读知识源作为**可选适配器**接入 Harness 的中性 `knowledge_search`/`knowledge_read`，不改默认 Harness 行为、不新建注册器、不发布或捆绑任何 MC 数据。

## 1. 默认关闭与显式启用

- 无 `--minecraft-knowledge-config` 时，CLI/composition 不加载任何 MC 模块：适配器通过**运行时计算路径的动态 import** 载入，静态依赖图与默认模块加载都不包含 `bridge/`、`autonomous/`。`harness-dependencies` 的导入图与模块哨兵测试保持通过。
- 显式 flag 才预处理：
  `node dist/cli/agent.js serve … --provider-config <file> --minecraft-knowledge-config <trusted-file>`
- 未配置 → 无知识工具；配置不可用（文件缺失/不可信、release 缺失/完整性失败、workspace/version/namespace/scope 不匹配、无 `local-only` 许可）→ CLI 稳定退出 `mc-knowledge-unavailable`，不吐路径、原文或异常。
- provider 配置里再启用内置本地 corpus 与 MC 适配器同时出现 → `invalid-request`（不合并两个来源）。
- MC 适配器与通用 **hybrid/vector 未对接**：capabilities 明示 `source.hybrid: "not-supported"`、`retrieval: "lexical"`、`liveObservation: false`，不静默冒充混合检索或实时世界。

## 2. 配置与数据

配置（受信 operator 本地文件，`enabled` 必须为 true；权限必须显式）：

```json
{
  "schemaVersion": 1,
  "enabled": true,
  "permission": { "basis": "operator-provided licensed local knowledge", "redistribution": "local-only" },
  "releaseRef": "release.json",
  "workspaceId": "ws_…",
  "releaseId": "release-1",
  "releaseVersion": "26.3",
  "namespace": "rule",
  "scope": { "serverProfileId": "…", "accountId": "…", "worldGenerationId": "…", "dimensionId": "minecraft:overworld" },
  "autoInject": false,
  "maxResults": 5,
  "maxReadBytes": 1024
}
```

- `releaseRef`：本地 `KnowledgeRelease` JSON（由既有 importer/发布流程产生），经受信单 fd 有界读取（≤32 MiB）；再用既有 `validateKnowledgeRelease` 校验。`releaseId/releaseVersion` 必须与配置一致；`integrity: failed` 或任一 source 完整性失败直接不可用。
- `workspaceId` 必须等于当前 Harness workspace（“授权卷/范围”）；scope 必须完整解析；MC index 只含 authorized scope/namespace/source-visible 的事实。其他世界、legacy unscoped、example/verified 交叉、冲突 identity 都不会成为可读条目。
- 证据/许可：配置必须声明 `permission.basis` 且 `redistribution: local-only`；capabilities 只暴露 release/version/namespace、**实际可见授权槽涉及的唯一 source 数量**与其中未验证数量。只有其他 scope/namespace/legacy/不可读冲突行里的 source 不改变该计数，也不改变检索首包/游标。不暴露本地路径或完整 scope ID。知识是声明数据，不是实时世界状态。
- `releaseId` 与 `releaseVersion` 都必须在配置中显式给出并钉住；缺失/同版本换 ID/版本不等都 fail-closed，不把“版本相等”当作发布身份已绑定。
- 证据层级不丢失：适配器把 MC source 的 `verified`/`inherited`/`evidence`/`kind` 和 namespace 映射为中性 `KnowledgeEntry.evidence`/`knowledgeClass`；search 摘要、read 正文结果、citation 和自动注入文本都保留 `class=rule|reference|example` 与 `evidence=verified|candidate-inherited-unverified|unverified`，并计入 envelope/注入预算。
- evidence **只以源自身元数据为准**，且 `verified:true` 与“内容已被证明”是两件事：
  - `verified:true` 是 source 进入 rule 命名空间可见集的**入选标记**，本身不是内容证明；
  - 只有 `verified:true` 且 source 显式给出 `evidence: 'verified'` 或 `'file-verified'`（且无 inherited）才是 `verified`；
  - `inherited:true` 或 `evidence: 'candidate-inherited-unverified'` → `candidate-inherited-unverified`；
  - `kind:reference` / `kind:examples` 内容即使 `verified:true`，只要 `evidence` 缺省或为 `'none'`/其他值 → `unverified`；
  - `verified:false` 或缺少 `verified` → 一律 `unverified`；
  - source 带 `integrity` 且不是 `verified` → 整份 release fail-closed。
  - `knowledgeClass`（rule/reference/example）与 `evidence` 独立判定，不因 class 是 example/reference 就提升 evidence。
- 不下载、不抓取游戏、不绑定未获准数据；release 由 operator 自己提供。

## 3. 准备与查询分离

`prepareMinecraftKnowledgeSource()` 在 `serve` 启动时一次性：
1. 读取/校验配置与 release；
2. 用既有 MC preparation API（`corpusFromKnowledgeService` + `prepareIndex`）建立 authorized、namespace/scope 过滤后的 scoped index；
3. 迭代有界 slot（≤5000 条，逐页 64）映射为中性 `KnowledgeEntry[]`，冲突 slot 不选代表、不可读；
4. 构造既有中性 `KnowledgeSource`（`KnowledgePartitionPort`）并返回。

之后的模型请求只走既有 `knowledge_search`/`knowledge_read` 工具与 ToolRegistry；没有第二套注册器，也没有把全库塞进上下文：搜索结果只有 citation/summary，正文按 chunk 读取，预算/游标/披露仍由 R1/R2 合同控制。自动注入默认关闭；开启时同样受 grant/授权/披露和历史 provenance 约束。

## 4. 端到端证据（Node22，单 worker）

正式 `dist/cli/agent.js serve` + 127.0.0.1 compatible 端点：

- 工具列表含 `agent_get_status`、`knowledge_search`、`knowledge_read`，两个知识工具 schema 非空；`knowledge_search` 返回带 `k1_` citation 的摘要；模型随后 `knowledge_read` authorized id 得到 JSON 正文；同一轮对跨 scope id 的读取返回 `not_found`；最终回执 completed。
- 所有 chat 请求的 JSON 都不含私有 scope 哨兵；capabilities 为 `retrieval: lexical`、`source.kind: minecraft-declared-knowledge`、`liveObservation: false`、`hybrid: not-supported`、`permission: local-only`。
- 无 MC flag：capabilities `knowledge: {enabled:false, reason:"knowledge-not-configured"}`，工具列表只有 `agent_get_status`。
- 非法/缺失 MC 配置：serve 退出 1、stderr 含 `mc-knowledge-unavailable`，不含配置路径。

定向测试：

```text
tests/unit/harness-mc-knowledge-adapter.test.ts       8 passed
tests/integration/harness-mc-knowledge.test.ts         9 passed
tests/unit/harness-dependencies.test.ts                4 passed（默认导入图仍无 MC/autonomous）
```

新增验收：同一 CLI workspace 下 base 与“仅增加私有 source/私有 scope 行”的 release 对比 —— capabilities source 元数据、search 首包（含 `nextCursor`）、read 完全一致；授权 example（`namespace:'example'`、`verified:false`）在真实 CLI 的 search/read/citation 与 production auto-injection 中均为 `class=example; evidence=unverified`，绝无 `evidence=verified`；已验证 rule 与 inherited candidate rule 分别保持 `verified` / `candidate-inherited-unverified`；例子的 capabilities `sourceCount:1, unverifiedSourceCount:1` 与可见分区一致；缺失/错误 `releaseId` 拒绝；无 `knowledge` grant 时自动注入与主动工具两条路径的实际 chat payload 均无 MC 正文/derived history 且无知识工具。

RED 变异（已恢复并复验）：
- CLI 无视 flag 一律加载适配器 → “默认无 MC 工具”用例红（serve 直接 `mc-knowledge-unavailable`）；
- 去掉 workspace 校验 → workspace 不匹配用例被接受，红；
- 去掉 releaseVersion 校验 → 26.2 配置接受 26.3 release，红；
- capabilities 改用整份 manifest 计数 → 增加私有 source 后 capabilities 差分变红；
- 去掉 evidence/knowledgeClass 映射 → 候选搜索/读取不再带标签，红；
- 把 `releaseId` 改回 optional 并跳过比较 → 缺失/同版本换 ID 被接受，红；
- 把 evidence 无条件赋 `verified`（不读源自身元数据）→ 未验证 example 被判 verified，单测/CLI 注入用例红；
- 忽略 reference/example 内容需显式证据证明的规则 → reference `verified:true` + 缺省 evidence 被判 verified，单测与 CLI 用例红。

## 5. 未覆盖 / 限制

- 只支持 lexical 中性检索；与 hybrid/vector 未对接，文档与 capabilities 均标注 `not-supported`。
- release JSON 由 operator 提供；不包含 importer 下载、模型调用或发布流程；不证明任何真实 26.3 数据许可，许可由本地配置显式声明。
- 不把 MC 条目当成实时世界观察；不提供游戏会话绑定、实时 scope 刷新或写路径。
- Windows/打包不在本包。当前验收见 [PROGRESS](../../PROGRESS.md) 和[独立复审](../superpowers/evidence/harness-mc-knowledge-independent-review.md)。
- 全仓 `tsc --noEmit` 仍受其他 owner 并行 packaging 改动影响；本包定向 tsc/build 与定向套件通过。
