# MC→Harness 冻结切片独立复审

最终独立验收 `done-limited`。从 `0cfe703c` 干净归档仅叠冻结 MC 包，Node22 全量 typecheck/build，四套定向 **28/28**。正式 CLI 实际回环确认 `kind:reference/verified:true` 的缺省 evidence → `unverified`、`file-verified` → `verified`；分别检查模型收到的 search/read、citation 与首轮注入，并核对授权分区计数。仅在独立副本把缺省改成显式 `none`，重复同两个正式 CLI 回环用例 **2/2**（不累加），结果与缺省一致。作者的 86 定向与本次独立结果不累加。未访问真实模型、游戏或真实发行数据，未纳入 Windows 实现。以下留存历次阻断与先前独立验证。独立 Node 22，在可信 HOME 下从现时 `origin/main` `0cfe703c58c8b9a4afb348e478a21467c9ee9b72` 干净归档，只叠 7 个本包源码/测试，未叠 Windows 包。全量 `npm run typecheck` / `npm run build`，以及 3 个定向文件 **10/10**。另以目录内实际没有 `dist/adapters/minecraft`、`dist/bridge`、`dist/autonomous` 的副本跑正式 CLI 默认入口：该选择用例 **1/1**、无知识工具。合成 5000 条可读、5001 条失败关闭；动态 import 三条路径都是源码固定常量，未见 config 可控 import specifier。未用真实游戏或远端模型。

## 最新冻结复审：example 已修，缺证 reference 仍被提升

同一干净基线仅叠冻结包，Node22 全量 typecheck/build 和四套定向 **26/26**。真实 CLI/回环覆盖了授权 `verified:false` example 的检索、读取、注入与 citation；也覆盖 verified rule 和 inherited candidate 对照。独立用构建产物补测合法的 `kind:'reference', verified:true`、`namespace:'rule'`（现有 MC 契约要求 `verified:true` 才能进入 rule 分区；source 的 `evidence` 是可选项）。同一 source/同一行仅改变 evidence：`none` → search/read/citation/注入均 `unverified`，计数 1；`file-verified` → `verified`，计数 0；**移除 evidence 属性 → `verified`，计数 0**，注入生产模板实为 `class=reference; evidence=verified`。这是 [Adapter 的 `sourceEvidence === undefined`](../../../src/adapters/minecraft/knowledge-adapter.ts#L176-L184) 分支，不是解析失败；原生 [source 形态](../../../src/bridge/minecraft/knowledge/knowledge-source.ts#L42-L50) 把来源 `verified` 准入标志与独立可选 evidence 分列，不能用前者覆盖本切片明确的缺证 reference 合同。[本切片文档](../../harness/mc-knowledge-adapter.md#L39-L40) 也承诺缺证不升级。现有 reference 用例在所有分支都继承 `verified:false`，不会进入该缺证分支。

仍 `not-done`：只补 `verified:true`、无 evidence 的合法 reference，对照显式 `none`、`file-verified`、候选和 verified rule；实际 Chat wire 的 search/read/注入/citation 与 capabilities 一致。不要把新边界反向扩到 MC 旧原生查询语义；未动产品或暂存。

## 上一冻结复审：未验证示例被标为 verified

独立仅叠冻结源码/测试于 `0cfe703c` 的干净树，全量 typecheck/build、定向 **21/21**；另在剥离三个 MC 模块目录的副本实测正式默认入口 **1/1**。候选 rule 的 `candidate-inherited-unverified`、私有追加不影响可见来源计数、必填 release ID/version、无 grant 回环对照已复核；不扩大冻结范围。

原证据等级合同仍失败：[投影](../../../src/adapters/minecraft/knowledge-adapter.ts#L169-L185) 对除候选 rule 之外的所有来源赋 `evidence:'verified'`。独立在上述构建里用严格配置 `namespace:'example'`，单条合成来源 `kind:'examples', verified:false, evidence:'none'`，一条同 namespace 的全局例子。结果 capabilities `unverifiedSourceCount:1`，但 `knowledge_search` 命中与 `knowledge_read` 均有 `knowledgeClass:'example', evidence:'verified'`；生产 `assembleKnowledgeContext` 的注入正文实测 `class=example; evidence=verified`，citation 也标 `verified`。这不是条目类别错误，而是明确提升证据等级；现有回环只测试候选 rule、把例子留在私有负例内，未覆盖授权示例。

唯一剩余验收项：对未经验证的 example 明确保留未验证等级（不允许显示 `verified`；可使用准确枚举、或不输出 evidence 且不会被默认解释为已验证），在正式 CLI 回环首轮自动注入和 search/read 结构化载荷用授权 example 作正例；已验证 rule 和 inherited candidate rule 保持各自分类/证据等级。本文下方是首次复审历史。未暂存、推送或触碰打包。

## 原阻断：MC 来源投影没有守住授权可见性和证据等级

1. **跨 scope/namespace 的 manifest 数量进入 capabilities。** [实现](../../../src/adapters/minecraft/knowledge-adapter.ts#L201-L214) 直接用整份 manifest；[runtime](../../../src/harness/core/runtime.ts#L201-L219) 公开该对象。独立对照：`rule` namespace、`world-1` 中两个授权条目。仅增加一个未验证 source 和其绑定 `world-private` 的 `example` 行，公开查询首包（含游标）深比较完全相同，`sourceCount` 却从 **2→3**，`unverifiedSourceCount` 从 **0→1**。未把这一侧信道误称为正文外发；它出现在 capabilities 的 source 元数据。
2. **已有的 `candidate-inherited-unverified` 在模型可见正文/citation 路径丢失。** 同一回归夹具含 `verified:true, inherited:true, evidence:'candidate-inherited-unverified'` 的 rule source，这符合现有 source 可见性合同；[已有 MC source](../../../src/bridge/minecraft/knowledge/knowledge-source.ts#L364-L373) 独立保留 evidence 与 `example` / `reference` / `rule` 层级。新[投影](../../../src/adapters/minecraft/knowledge-adapter.ts#L158-L173) 只保留 `sourceId`，`unverifiedSourceCount` 仍报 0；实际 `knowledge_read` 结果 `status:ok`, `namespace:rule`, `source:candidate`, `text:{"n":2}`，search snippet 与 read 均无任何 candidate 标签。同 namespace 的两个证据等级在普通工具结果中不可分辨，自动注入也不应把它表述为已证实世界事实。

**修复/定向验收：** capabilities 的来源计数从实际对该 scope/namespace 可披露的唯一来源计算，或省略计数；不能被只有其他 scope、其他 namespace、legacy 或不可读冲突的行改变。候选、示例和参考要有可信结构化或宿主生成的标签，不能依赖任意 source ID 或正文自述；如果中性合同不带足以标明层级的元数据，则失败关闭/不向模型提供这些条目，并如实写明。当选择保留时，覆盖 search、read、auto-injection、citation，保证完整计入现有预算。正式 CLI 加成对夹具：加私有来源后 capabilities、检索游标和模型字节不变；授权候选/示例不升级为 verified；无 `knowledge` grant 的自动注入和主动工具两路实收 chat bytes 均无 MC 正文或 derived history。此外配置文档称绑定 releaseId，但 schema `optional()` 且缺失分支不比较（[schema](../../../src/adapters/minecraft/knowledge-adapter.ts#L28-L45)、[check](../../../src/adapters/minecraft/knowledge-adapter.ts#L120-L127)）；应明确固定 release ID 并加同版本替换 ID 的负例，不把版本相等当已绑定 release。保留 5000/5001、冲突失败关闭、默认纯 Harness-only 入口，以及仅 lexical / 非实时世界边界。
