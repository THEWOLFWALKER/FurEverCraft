# R1/R2 独立复审：同包两项验收合同

最终复审 `done-limited`（整合基线 `e6d419c`）：Node 22 两套定向 **13/13**。真实 corpus 测试通过恰好 4 MiB、+1、预检后增长和 FIFO/替换；实现对同 fd 做 fstat + max+1 读取。真实回环分别覆盖正式 CLI 静态 grant、有授权 read/search 和主动检索/自动注入派生历史的撤权/再授权；撤权后的实收字节无哨兵。测试 mutable grant 只用于同一 runtime 的注入式宿主，不是 CLI 热切换。作者定向 38 与回归 48 有交叠，不累加；build/typecheck 为作者证据。未重跑全仓，未调用实际外部模型。以下保留基线 `9153543` 的历史反例与验收合同。

## 1. Corpus 预检不能替代有界读取

[当前 loader](../../../src/harness/knowledge/local-corpus.ts#L56-L69) 先按路径 `statSync` 再按路径 `readFileSync`，既未固定同一对象，也没有读取实际字节上限。Node 22 独立回归：在合成小普通文件 `stat` 取回后用 test-only Node FS shim 追加合法 JSON 尾随空白；生产 loader 接受并产生可查条目，物理字节 **4,194,529**，超过声明的 4 MiB。只动本次自有文件，不涉及真实配置或其他进程。

**通过条件**：按 B0 原则但保留 corpus 独立 4 MiB 额度：受信本机路径及祖先、同一路径语义、不随链接、不等待 FIFO；只用一个非阻塞、no-follow 句柄，fstat 普通文件/归属/权限/大小，同 FD 有界读至 max+1 后关闭；增长/换项不绕过读取上限；异常统一 `knowledge/index-invalid`，正式 composition 保持固定公开错误，不吐路径、内容、原始异常。最小回归含可查询普通文件与恰好上限、上限+1/预检后追加、直接及替换为自有 FIFO（硬超时）、不可信祖先。scope/version/source 过滤不挪到公开计数/分页/字节预算之后；保留小而合法的分区正例与真实 JSON envelope/续读边界。

## 2. 保护整轮派生 history，而不只是 tool result

[history 提交](../../../src/harness/core/runtime.ts#L469-L479) 即使标记 `knowledgeUsed` 也保留最终 assistant 文字，自动注入则可能完全不标记；[sanitizeHistory](../../../src/harness/core/runtime.ts#L556-L569) 也会保留文字。首轮 [categories](../../../src/harness/core/runtime.ts#L409-L427) 仅对当轮注入打知识标记，既有 history 不携带 provenance。独立 Node 22 同一 runtime + 注入式 completion stub：有 knowledge grant 的 `knowledge_search` 确实把合成 `QUOTA_CANARY_456` 放入请求并以 `knowledge` 标记；模型最终答复回显该串。撤掉测试宿主当前 `knowledge` 类别，保留 `history`；下条消息的 completion 请求实际包含旧 assistant 哨兵，类别却不含 `knowledge`。这证实 runtime 边界，不是正式 CLI 热切 grant 的声明：正式 CLI 固定每进程加载 grant，history 当前只在内存，不能换配置后声称同一正式进程已复现。

**通过条件**：从实际注入/有内容的检索以及已披露的派生历史起保守标记 provenance，覆盖随后的最终 assistant 文本、其他工具参数、结果及后续派生回合；不能靠字符串清洗或仅过滤 `knowledge_*` 名字。回放未认证旧派生内容时保守剔除；缺相关授权时后续 transport 仍可收到不依赖知识的请求，但不得收到整轮的知识派生部分；如允许在授权时回放派生历史，则每个实际含有派生内容的 transport（包括 retry）都需 `knowledge` 类别。首条 ephemeral 本地答复仍可对当前已授权操作员返回，不能经旧 history/持久回执再披露。

加入一个**同一 runtime + 测试专用可变 grant + 捕获实际发往环回端点的 bytes** 的回归，分别覆盖自动注入和主动 search/read 路径，让模型使用同一哨兵回显并放入工具参数；撤掉 knowledge 但保留 history 后，下轮端点收请求却不含任何旧派生哨兵、参数或结果。有授权的正常多轮及自动注入默认关闭仍可主动 search→read 为正例；另保留正式 CLI 无知识 grant 从启动起的环回用例（不声称配置热切）。只修本包两个边界，不接 MC 源/向量，不碰 Gateway/B0/B1/B2。
