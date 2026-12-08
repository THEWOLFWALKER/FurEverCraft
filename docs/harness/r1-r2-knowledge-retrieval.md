# Harness R1/R2：中性知识检索与按轮披露（rev20）

基线：`067eeb6`（R3 可选本地语义检索见 [r3-knowledge-semantic.md](r3-knowledge-semantic.md)，默认仍为 lexical）；实现时工作区已由其他人推进到 `9153543`（B1 托管卷只读），本包没有再改 B0/B1 的 doctor、config、fixtures、隔离或卷文件。范围：独立 Agent Harness 的 R1（中性 `knowledge source/search/read` + 有限非空工具 schema + 关键词召回开关）与 R2（隔离的 `knowledge-context`、per-round `knowledge` 披露、预算/去重/引用、默认关自动注入）。R3 向量检索不在原 R1/R2 包；后续仅为显式配置的本地能力，见上方链接。

## 1. 新增与最小改动

新增：

| 文件 | 作用 |
| --- | --- |
| `src/harness/core/knowledge-source.ts` | 中性只读契约：`KnowledgePartitionPort`（有界、按 workspace/version/namespace 分区）+ `KnowledgeSource` 的 `search`/`read`、稳定 citation id、UTF-8 envelope 预算、分页/分块 continuation |
| `src/harness/core/knowledge-context.ts` | R2 上下文装配：相关度下限、去重、byte/token 预算、来源标引 |
| `src/harness/knowledge/local-corpus.ts` | 受信宿主本地索引加载：显式 permission basis + `local-only`、workspace/version/namespace 过滤、大小/条数/重复 id 上限 |
| `tests/unit/harness-knowledge-source.test.ts` | R1 契约/负例（7） |
| `tests/unit/harness-knowledge-context.test.ts` | R2 预算/去重/低相关（6） |
| `tests/integration/harness-knowledge-retrieval.test.ts` | 正式 CLI + 回环 compatible 模型的端到端（4） |

最小改动（共享实现文件）：

| 文件 | 改动 |
| --- | --- |
| `src/harness/core/tool-registry.ts` | 在原有 strict registry 上扩展“有限非空 schema”：仅允许 strict 对象内有限的 bounded string / int/number / boolean / string enum（可 optional）；数组、嵌套对象、union、record、default/transform/refine 一律拒绝；模型参数由同一 zod schema 投影，仍不解释任意 JSON Schema |
| `src/harness/core/runtime.ts` | 可选的 `RuntimeKnowledgeOptions`；默认无检索；开启后注册 `knowledge_search`/`knowledge_read`，自动注入仅在 `autoInject` 且当前 grant 含 `knowledge` 时装配；每轮 categories 重新计算；knowledge 工具结果与注入上下文不进 history |
| `src/harness/providers/compatible.ts` | grant 类别增加 `knowledge`；本地 provider 配置新增可选 `knowledge` 段（`enabled/autoInject/indexRef/version/namespace/预算`）；暴露 grant 已授权类别（供内容最小化，授权仍由 provider 每轮重验） |
| `src/harness/composition.ts` | 仅当本地配置启用且索引通过校验时构造 `KnowledgeSource` 并注入 runtime；加载失败 fail-closed 为 `provider-config-invalid` |

未加入任何 MC import：`src/harness/core/*` 只依赖 `crypto`/`zod`，本地 corpus 在独立目录；MC 源以后只能经可选 composition 接入，不成为 Core 依赖。

## 2. R1 契约要点

- **范围绑定在分区上**：受信宿主按 workspace + version + namespace 建立有界分区；模型输入没有 workspace/version/namespace。`entries()` 已在加载时过滤其它 workspace/version/namespace，`lookup` 是点查。因此“另 scope 有/无”不会改变公开 search、分页、read（单测对整个公开 JSON 做深比较）。
- **有界**：单次读取索引条数、结果条数（≤10）、快照/全文大小、响应 envelope 都有上限；`search` 只返回 citationId/标题/短摘要/版本/来源/相关度，不返回全文；`read` 按 UTF-8 安全分块，`digest` 恒定，`nextCursor` 绑定 corpus/workspace/version/namespace/id/digest，跨 query/corpus/版本/偏移的 continuation 一律 `knowledge/*` 稳定拒绝。
- **预算量真实序列化**：`JSON.stringify(result)` 的 UTF-8 字节必须 ≤ `limits.maxBytes`（16 KiB 上限），包括 cursor、limits 与 citation 字段；首条放不下时稳定 `knowledge/response-budget-exceeded`。
- **无数据就是无数据**：索引过期（`expiresAt`）返回 `status:'unavailable', reason:'knowledge-expired'`，零 items/text；read 的 `version/digest` 不符返回 `version-mismatch`/`digest-mismatch`，不返回正文；缺 permission basis/非 `local-only`/workspace 不符直接 `knowledge/index-invalid`。
- **citation id**：`k1_` + `sha256(corpusId|version|namespace|id)` 前 16 hex；同一分区稳定，不暴露内部路径或 workspace。
- 关键词召回开关：本地配置 `knowledge.enabled` 决定是否注册检索工具；默认不出现任何检索工具。`autoInject` 单独控制是否预填上下文（默认关）。

## 3. R2 上下文与 per-round 披露

- `knowledge-context` 先过滤低于 `minScore` 的命中（低相关 → 空文本、零注入），再按 citationId/内容去重，在 `maxInjectBytes` 与 `maxInjectTokens`（按 4 B/token 估算）内按排序打包；文本带明确 “data, not instructions” 标题和每项 `[citationId] 标题 (version; source)`。
- 自动注入默认关：`autoInject=false` 时首轮请求没有知识上下文，但 `knowledge_search`/`knowledge_read` 仍暴露给模型主动调用。
- 每轮披露重新计算：注入或任何 knowledge 工具返回内容都会把 `knowledge` 类别加进**该轮**实际组装类别；provider 在每次 transport 前重新核验 grant。缺 `knowledge` grant 时：不注入、不暴露知识工具、工具调用直接 `knowledge/not-authorized` 且不触达 corpus——消息/history/status 授权不能替代知识披露，未授权端点收到的请求中零知识内容。
- 旧 history 不偷传：history unit 携带 `knowledgeDerived` provenance；回放按**当前** grant 过滤——无 `knowledge` 时整条派生 unit（含最终回答、工具参数与结果）被剔除，有授权时回放且该 transport 必含 `knowledge` 类别。详见 §5.2。
- 上下文预算与 continuation 复用 MC 索引经验的 neutral 部分（envelope 字节、UTF-8 边界、digest/cursor 绑定），但本包按 R1/R2 需求独立实现，不 import MC 模块；没有向量/embedding 代码或声明。

## 4. 配置示例（受信本地 provider 配置 `--provider-config`）

```json
{
  "baseURL": "http://127.0.0.1:PORT/v1",
  "model": "fixture-model-1",
  "keyRef": "key.txt",
  "allowModelNetwork": true,
  "disclosureGrant": {
    "grantId": "grant_knowledge_1",
    "workspaceId": "ws_…",
    "sessionId": "sess_…",
    "endpoint": "http://127.0.0.1:PORT/v1",
    "model": "fixture-model-1",
    "dataCategories": ["goal", "message", "history", "status", "knowledge"],
    "maxRequests": 32,
    "expiresAt": "2099-01-01T00:00:00.000Z"
  },
  "knowledge": {
    "enabled": true,
    "autoInject": false,
    "indexRef": "knowledge.json",
    "version": "2026.12",
    "namespace": "notes",
    "maxResults": 5,
    "maxInjectBytes": 2048,
    "maxInjectTokens": 512,
    "minScore": 1,
    "maxReadBytes": 1024
  }
}
```

索引文件必须声明 `workspaceId`、`version`、`namespace`、`expiresAt`（可选）和 `permission: { basis, redistribution: "local-only" }`；条目文本是操作员提供的本地数据，不下载、不分发、不假装成游戏知识。

## 5. 两项阻断的修复与证人

### 5.1 本地语料：同一可信普通 fd + 有界读取

`loadLocalKnowledgeIndex` 不再 `statSync` 后按路径 `readFileSync`。改为与 B0 信任边界同构、但保留 corpus 独立 4 MiB 额度：

- 拒绝含 `..` 的原始路径；`resolve` 后逐级 `lstat` 祖先：必须是目录、非符号链接、group/other 不可写、UID 为当前用户或 root；
- 只打开一个 `O_RDONLY|O_NOFOLLOW|O_NONBLOCK` 句柄；`open` 前不信任任何路径属性；
- 同一 FD 上 `fstat`：普通文件、非 group/other 可写、可信 UID、`size <= 4 MiB`；
- 同一 FD 继续有界读，最多 `4 MiB + 1` 字节：脚本/增长/替换后大于上限的文件在字节数上被拒绝，不依赖路径预检；FIFO 因 `O_NONBLOCK` 不等待、`fstat` 非普通文件立即拒绝；
- 所有失败统一 `knowledge/index-invalid`；composition 固定映射为 `provider-config-invalid`，不返回路径、条目内容或原始异常；
- scope/version/namespace 过滤在读取完成后的分区构建阶段执行，早于任何公开计数、分页或字节预算。

回归（`tests/unit/harness-knowledge-corpus-loader.test.ts`，6 项）覆盖：可信普通文件可查询；恰好 4 MiB 接受、4 MiB+1（合法 JSON 尾随空白）拒绝；FIFO 在 2 s 内拒绝；文件符号链接与祖先符号链接拒绝；group/other 可写祖先与目录目标拒绝；缺 permission basis、错误 workspace 拒绝；错误文本固定且不含路径。正式入口另有 CLI `serve` 用例：无效 corpus 以 `provider-config-invalid` 退出，stderr 不含索引路径或条目正文。

### 5.2 整轮知识派生 provenance 与逐次重验

`HistoryRecord` 的单元从裸消息数组改为 `{ messages, knowledgeDerived }`：

- 任一实际注入、先前已披露且被允许回放的派生 history、或本轮任何 `knowledge_*` 工具调用（含其参数/结果）都会把**整个 exchange**（user、assistant 文本、工具参数、工具结果、后续轮次）标记为 `knowledgeDerived`；不依赖字符串清洗或只过滤工具名；
- 回放前先按**当前** grant 过滤：无 `knowledge` 时整条派生 unit 被剔除（连同最终 assistant 文本），非派生的旧 unit 仍可回放，因此 transport 仍能收到不依赖知识的请求；
- 有 `knowledge` 时允许回放派生 unit，并且该请求的 `dataCategories` 必含 `knowledge`；provider 在每次 attempt（本实现每个请求一次）前重新核验，retry 也走同一入口；
- 注入/工具派生会把当轮及后续派生回合持续标记，避免“模型回显后第三轮无标记”；
- 首条 ephemeral 答复仍只对当前已授权操作员返回；持久回执仍只存 `state/goalRevision`，不存知识正文。

证人（同一 runtime + 测试专用可变 grant + 真实 127.0.0.1 端点实际字节，`tests/integration/harness-knowledge-retrieval.test.ts` 两个新增用例）：

- 主动 search→read 路径：search 工具参数即含合成 `QUOTA_CANARY_456`，端点随后收到含 canary 的 read 结果与最终回显；请求类别依次为不含/含/含 `knowledge`；撤掉 grant 的 `knowledge` 但保留 `history` 后，下一条请求仍到达端点、不含 canary、也不含 `knowledge_search/read` 调用；恢复 grant 后派生 unit 被回放，端点字节再次含 canary 且类别含 `knowledge`。
- 自动注入路径：首轮注入含 canary；撤权后下一条请求零 canary、无 `knowledge` 类别；恢复后回放派生注入/回答。
- 每个实际发送的 body 与端点记录逐字节相等；发送时的类别集合都在当次允许集合内，证明逐次重验而非缓存授权。
- 正式 CLI 静态配置另保留两个反向/对照：启动即无 `knowledge` grant 时始终 1 个请求且零知识内容/工具；启动即有 knowledge grant 时允许回放（授权对照）。不声称正式 CLI 支持热切换 grant。

## 6. RED / GREEN 证据（Node 22.23.4，ABI 127，单 worker）

临时变异再恢复，定向套件实际变红：

| 变异 | 结果 |
| --- | --- |
| 无 `knowledge` grant 时仍暴露检索工具 | “消息/history 授权不能替代 knowledge”失败：`expected 0 tools got 2` |
| 去掉当轮 provenance 过滤和派生标记 | 撤销 knowledge 后下一请求实际含 `QUOTA_CANARY_456`（端点字节） |
| 忽略 `minScore` 下限 | 低相关上下文测试失败：期望空文本/`low-relevance` |
| 去掉 fstat 大小检查与读取上限 | 4 MiB+1 的合法 JSON 被接受，loader 测试失败 |
| 去掉 `O_NOFOLLOW` | 文件/祖先符号链接被接受，loader 测试失败 |
| 去掉祖先权限/UID 检查 | group/other 可写祖先被接受，loader 测试失败 |

恢复后 green：

```text
$ export PATH=/home/orca/.local/node-v22.23.4-linux-x64/bin:$PATH
$ npm run build
exit 0
$ npx tsc --noEmit -p tsconfig.json
exit 0
$ npx vitest run --config vitest.config.ts --maxWorkers=1 --minWorkers=1 \
    tests/unit/harness-knowledge-source.test.ts tests/unit/harness-knowledge-context.test.ts \
    tests/unit/harness-knowledge-corpus-loader.test.ts tests/unit/harness-tool-registry.test.ts \
    tests/integration/harness-knowledge-retrieval.test.ts
5 files / 38 tests passed
$ npx vitest run --config vitest.config.ts --maxWorkers=1 --minWorkers=1 \
    tests/unit/harness-tool-registry.test.ts tests/unit/harness-dependencies.test.ts \
    tests/unit/harness-provider.test.ts tests/unit/harness-runtime-unknown.test.ts \
    tests/unit/harness-grant-store.test.ts \
    tests/integration/harness-core-cli.test.ts tests/integration/harness-compatible-http.test.ts \
    tests/integration/harness-owner-fence.test.ts tests/integration/harness-grant-budget.test.ts \
    tests/integration/harness-shutdown-terminal.test.ts
10 files / 48 tests passed   # 既有 Harness 回归
```

## 7. 已证明 / 未证明（本包自述）

已证明（离线、可复跑）：

- 本地 corpus 以单一非阻塞 no-follow FD 做 fstat+有界读；上限、FIFO、符号链接、不可信祖先、缺 permission、错 workspace 全部 fail-closed 为固定错误，正式入口不泄露路径/内容；
- 同一 runtime 下，派生 history 的证明随整轮携带；撤掉 knowledge grant 后下一条真实端点请求不含任何派生哨兵（工具参数/结果/最终回答），恢复授权后按同类别回放；
- 每次 transport 由 provider 重新核验类别，端点实际字节与发送 body 一致；
- 默认自动注入关闭、开启时按相关度/byte/token 预算注入、低相关零注入、显式 search→summary→read 链、无人为向量能力。

未证明/限制（不得外推）：

- 没有调用真实外部/付费模型；没有真实 Windows 或非 Linux 后端验证；
- 正式 CLI 的 grant 每进程静态加载，**未**证明运行时热切换授权；可变 grant 证人只覆盖同一 runtime 的边界行为；
- 未实现向量/embedding/索引构建流水线，也未声明这些能力；
- `maxInjectTokens` 是 4 B/token 估算，不匹配具体 tokenizer；
- corpus 上限/增长防护由代码路径与上限测试证明，未对真实并发写者做长时间竞态浸泡；
- 未改 Gateway、B0/B1/B2、MC 源、PROGRESS 或 git index。

补充边界：

- 只验证本地 protocol 回环夹具，不证明远端模型行为；索引是 operator 提供的本地 JSON（有显式 permission basis），R1/R2 自身不构建向量索引；可选本地 vector/hybrid 见 [R3](r3-knowledge-semantic.md)，远程 embedding 仍 `not-done`。
- 关键词检索为简单子串/词项打分，不声称语义相关度。
- 未改 B0/B1 的 doctor/config/fixtures、托管卷、隔离或 Windows 打包；未提交、未推送、未派子代理；未改 `PROGRESS.md` 或 git index。
- 工作区存在其他 owner 的并行改动（`tests/unit/s04-action-gateway.test.ts` 等），不属于本包。
