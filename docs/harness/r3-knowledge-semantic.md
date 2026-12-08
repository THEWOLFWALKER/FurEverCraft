# Harness R3：可选本地向量/混合检索（rev20）

基线 `3cfcdb4`（R1/R2 已并入）。本包只加 R3 的可选本地语义检索，不改默认检索、知识披露、Gateway/B0/B1/B2 或 `PROGRESS.md`；未提交、未推送、未派子代理。

## 1. 范围与不承诺

- **默认仍是 lexical**：`knowledge.retrieval` 缺省 `lexical`，不建索引、不加载 embedding 后端、零 embedding 请求；R1/R2 的 scope/version/permission 过滤、预算、去重、citation、披露规则不变。
- **显式选择才启用**：`retrieval: hybrid|vector` 必须同时给出受信本地 `embedding` 配置与 `vectorIndexRef`（预构建）或 `buildVectorIndex: true`；否则 `provider-config-invalid`。这是独立的本地语义授权开关。
- **只接受操作员本地后端**：`kind: loopback-http` 仅允许数字回环（`127.0.0.1`/`::1`）；显式 `license: {basis, redistribution: local-only}`；不自动发现/下载/安装权重，不访问远程 endpoint，不做默认降级到云端。
- **不冒充真实语义模型**：本包不附带模型或手工 hash/词频向量；测试使用固定 fixture 向量只证明 index/ranking/fallback 管线，不宣传任何模型质量。真实模型需操作员自备本地服务，质量证据本包标 `blocked-external`。
- 远程 embedding（独立 grant + 持久额度）不在本包，`not-done`。

## 2. 实现

| 文件 | 作用 |
| --- | --- |
| `src/harness/core/embeddings.ts` | 中立 embedding 合同：fingerprint（provider/model/version/dimension/normalizer）、batch 上限、维度/有限值校验、cosine；零范数返回 0 而非假匹配 |
| `src/harness/knowledge/local-embedding-provider.ts` | 真实可配本地后端适配器：数字回环 HTTP `/embeddings`，超时、流式有界响应读取（超限即取消）、维度/条数校验、禁止 redirect；构造不发起网络，只在查询时批量嵌入 |
| `src/harness/knowledge/vector-index.ts` | 预构建索引加载与构建：scope/corpus id 集合/模型指纹/维度/许可校验；任何不匹配显式 `vector-index-invalidated` |
| `src/harness/core/knowledge-source.ts` | `searchSemantic()`：hybrid/vector 排名、cosine 下限、cursor 绑定检索状态与模型指纹、envelope 预算；失败时显式 `lexical-fallback` 或 `unavailable` |
| `src/harness/providers/compatible.ts` | 受信本地配置新增 `retrieval/fallback/embedding/vectorIndexRef/buildVectorIndex/minSemanticScore` 及交叉校验 |
| `src/harness/composition.ts` | lexical 路径不变；语义模式懒加载索引/构建，失败不伪造后端；capabilities 暴露 retrieval/semantic 状态 |
| `src/harness/core/runtime.ts` | 检索工具与自动注入走 `searchSemantic`；语义模式不再套用 lexical `minScore`；capabilities 暴露 `retrieval` 与 `semantic` |

排名：hybrid = `0.5 * lexicalNorm + 0.5 * max(0, cosine)`，仅在 `lexical>0` 或 `cosine >= minSemanticScore`（默认 0.25）时入选；vector = cosine 且过阈值。分数保留 6 位小数，排序按分数降序、id 升序，稳定可复现。

**索引/游标绑定（复审 A）：**
- 预构建索引必须声明 `partitionDigest` = 规范化授权分区摘要（corpus/workspace/version/namespace + 每条 `id/title/text/source`）；加载时与实际授权分区重算值比对。同 id 改正文、私有行以外的可排名数据变化、维度/模型/scope 不符、重复/缺失/多余 id 均 `vector-index-invalidated`；只有私有行（不在授权分区）变化仍可通过。
- 索引代 `generation = sha256(fingerprint + partitionDigest + 规范向量快照)`。semantic cursor 指纹包含 `partitionDigest + generation + mode + model fingerprint + query`；旧索引快照、改正文、换模型/维度或旧 cursor 一律拒绝。cursor 在本 source 尚未加载任何索引代时直接拒绝，**不会触发 build 或 query embedding**；同代 cursor 是正常对照（可继续分页）。
- lexical cursor 也绑定 partitionDigest，正文变化后的旧页不再混用。

**授权/取消/迟到结果（复审 B）：**
- `searchSemantic(input, { authorize, signal })` 与 `buildVectorIndex({ binding, checkAuthorized, signal })` 在每次构造/读取索引、每个 build batch 发送前、query embedding 发送前，以及每个 await 返回后重检：session/goal/owner/cancel（runtime 回调）、corpus expiry（source）、signal.aborted。
- 已发出的本地 embedding 请求不能撤回（不虚报）；但其迟到响应在授权/取消变化后被丢弃，不参与排名、不发布索引、不触发下一次 chat transport。取消信号传入本地 HTTP（fetch abort）与 build 批次循环。
- 权限/到期/取消不是“后端故障”：**不会**触发带正文的 lexical fallback；显式 fallback 同样先通过相同授权检查，并沿用 R1/R2 scope、低相关阈值、派生历史披露与完整序列化预算（含 fallback 字段）。真正的后端故障才按配置 `fallback: lexical|none` 显式降级。
- 自动注入在首个 chat `complete()` 前用同一授权回调；若期间授权/到期变化则丢弃注入，消息继续但不含知识内容；知识工具在工具调用前后都重检，迟到结果不会进入下一次 model payload。
- 已发送的 embedding 字节不能撤回；文档与测试都只声称“拒绝下一发/丢弃迟到结果”，不声称撤回。

## 3. 配置示例（受信本地 provider 配置）

```json
"knowledge": {
  "enabled": true,
  "autoInject": false,
  "indexRef": "knowledge.json",
  "version": "2026.12",
  "namespace": "notes",
  "retrieval": "hybrid",
  "fallback": "lexical",
  "minSemanticScore": 0.25,
  "embedding": {
    "kind": "loopback-http",
    "baseURL": "http://127.0.0.1:8080",
    "providerId": "local-embed",
    "modelId": "bge-small-zh",
    "modelVersion": "1.5",
    "dimension": 512,
    "normalizerVersion": "v1",
    "timeoutMs": 5000,
    "license": { "basis": "operator-provided local model", "redistribution": "local-only" }
  },
  "vectorIndexRef": "vectors.json"
}
```

索引文件声明 `corpusId/workspaceId/version/namespace/permission/fingerprint/entries[{id,vector}]`；预构建或启动后首次查询构建（`buildVectorIndex: true`，批量 32，最多 5000 条）。

## 4. 固定语料与指标（fixture-only，不代表模型质量）

固定 3 条授权语料 + 1 条跨作用域私有语料：词面精确（quota）、改写（"Compensation for leftover balance is prorated." 对查询 "quota allowance"）、无关（foliage）、跨作用域重复。固定 3 个查询（quota / quota allowance / foliage）的 recall@3：

| 检索 | recall@3 |
| --- | --- |
| lexical baseline | 2/3（改写查询为 0） |
| hybrid（fixture 向量） | 3/3 |

断言：改写目标只在 hybrid 出现；词面精确在两者均保留；无关条目不进入 top-3；跨作用域私有 id/内容在两种模式都不出现。该表只证明固定 fixture 下的管线与相对基线，不证明任何 embedding 模型的真实语义质量。

**Fallback 的最终 wire 预算与有效词面阈值（复审冻结项）：**
- lexical fallback 不再先 `search()` 打包再追加 `degraded/reason/retrieval`。成功、无结果、过期/不可用的所有 fallback 返回都走同一个 lexical packer：metadata 与 `nextCursor` 一起进入候选结果，按完整 `JSON.stringify` UTF-8 字节判断；超预算时缩页并生成对应的继续游标，首个命中也放不下则稳定 `knowledge/response-budget-exceeded`，不会超预算或跳过/重复条目。
- fallback cursor 携带降级原因并绑定 `partitionDigest`；续读走同一 lexical packer，保持顺序、无重复、每个授权条目最终可达。该 cursor 不能与语义 cursor 混用。
- 自动注入按**有效评分类型**选择阈值：真正的 hybrid/vector 用语义阈值；`degraded: lexical-fallback` 使用配置的 R1/R2 lexical `minScore`，低相关/无关条目不注入，高相关正常注入，主动检索始终可用。真实语义阈值不变。
- 新增测试：词面五条命中下动态最小自洽预算（含 `limits.maxBytes` 位数）的降级分页完整性；固定 1638 B 边界逐页实测；低/高/无关三档 + 自动注入故障回环；RED 变异为“先打包再追加 metadata”（实际 1657 B > 1573 B 限额）与“fallback 仍用语义阈值”（低相关条目被注入）。

## 5. 端到端独立证据（Node 22.23.4，单 worker）

真实构建的 `dist/cli/agent.js serve` + 正式 control API + 两个 127.0.0.1 端点（compatible chat 与 embedding）。embedding fixture 记录原始请求字节：

- hybrid：配置显式 hybrid + 预构建索引；第一次 chat 请求发起 `knowledge_search`，embedding 端点实际收到 `{"model":"fixture-embed","input":["quota allowance"]}`（逐字节断言），tool result 为 `retrieval: "hybrid"`，包含改写条目与精确条目、不含无关/跨作用域内容；capabilities 显示 `knowledge.retrieval: "hybrid"`、`semantic.configured: true`。
- lexical-only（缺省/显式）：同一查询下 tool result 无改写条目，embedding 请求数 **0**；capabilities 显示 lexical、semantic 未配置。
- 后端故障：embedding 返回 503。`fallback: "lexical"` 时 tool result 为 `degraded: "lexical-fallback"`、`reason: "embedding-unavailable"` 且仍含词面命中；`fallback: "none"` 时为 `status: "unavailable"`、零 items。
- 索引失效：索引 fingerprint `modelVersion 0.9.0` 与配置 1.0.0 不符 → `degraded: "lexical-fallback"`、`reason: "vector-index-invalidated"`，绝不使用旧向量。
- 静态 CLI 边界：过期 corpus 时 tool result 为 `status: "unavailable"`、`reason: "knowledge-expired"`，embedding 请求 **0**；错误 session 时 provider 在 transport 前拒绝，chat 与 embedding 请求均 **0**。
- 取消：同一 runtime 下，embedding 请求在途时 pause 成功，随后放行迟到响应；message 收据 `rejected`，chat `complete` 只发生 1 次，迟到向量未进入下一次 model payload。

RED 变异（已恢复）：
- 去掉语义检索的 scope/version 过滤 → 私有 `note-private` 出现在结果，单测失败；
- runtime 检索回退到 `search()`（lexical）→ hybrid 端到端测试失败（无 `retrieval: hybrid`、无 paraphrase）；
- 关闭索引 fingerprint 比较 → 旧模型索引被接受，指纹测试失败；
- 去掉 `partitionDigest` 比较 → 同 id 改正文的旧索引被接受；
- 从 cursor 指纹去掉 `generation` → 另一索引代的 cursor 被接受；
- 去掉 build 批次前后授权检查 → 撤权后仍发下一批（batch 数 2）；
- 去掉 query embedding await 之后的 authorize → 到期后仍返回 `status: ok`；
- fallback 先打包再追加 metadata → 实际 JSON 超出限额（1657 B > 1573 B）；
- fallback 自动注入误用语义阈值 0 → 低相关条目被注入。

## 6. 状态

- lexical-only 默认与 R1/R2 行为：**done-offline**（既有 38 项 R1/R2 回归 + 48 项 Harness 回归）。
- 本地 hybrid/vector 管线、显式配置、失败/降级、索引/游标绑定、授权/取消/迟到结果、预算/引用/披露：**done-limited** — 端到端仅使用 127.0.0.1 合同夹具；真实 embedding 模型及其语义质量未验证。
- 真实本地模型质量/仓库外模型：**blocked-external** — 需操作员自备有许可的本地模型与权重；本包不下载、不捆绑。
- 远程 embedding、独立远程 grant/持久额度、ANN 索引：**not-done**；vector 模式为 ≤5000 条的有界暴力 cosine，不声称大规模性能。
- 旧索引没有 `partitionDigest` 字段会被判为 invalidated，需要操作员按新合同重新生成；这是有意的 fail-closed 迁移。
- 全仓 `tsc --noEmit` 当前被另一 owner 的并行 packaging 改动（`tests/packaging/windows-offline.test.ts`）阻断；本包定向 `tsc` 与 build 通过，未修改该文件。
- 未改 `PROGRESS.md`/git index；未提交/推送；与全仓校验线错峰执行。

验证命令（最终）：

```text
npx tsc --noEmit && npm run build
npx vitest run --config vitest.config.ts --maxWorkers=1 --minWorkers=1 \
  tests/unit/harness-knowledge-semantic.test.ts tests/integration/harness-knowledge-semantic.test.ts
→ 2 files / 26 tests passed
```
