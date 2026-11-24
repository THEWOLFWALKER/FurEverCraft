# Agent 会话与协议兼容核对 · 2026-11-22

项目同时保留 OpenAI Chat Completions 和 Anthropic Messages。OpenAI 原生 compact 返回用于 Responses API 的事件项，Claude 的原生 compact 则用 Messages 的专用内容块。双供应商切换需要保留可重新序列化的公共历史，因此本项目在 ProviderSession 做本地压缩，并把治理规则与当前事实独立注入。原生 compact 可作为未来单供应商内部优化，需要先证明其结果能够跨供应商重建。参考 [OpenAI Chat Completions](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)、[OpenAI Compaction](https://developers.openai.com/api/docs/guides/compaction)、[Claude Context Editing](https://platform.claude.com/docs/en/build-with-claude/context-editing)。

限流会持续发生在长任务中。两个 HTTP 适配器沿用统一的 ProviderRequestRunner，滚动预算可以跨使用同一个 SharedProviderRuntime 的适配器共享。每次请求的时间上限覆盖排队、退避和传输。收到 Retry-After 时等待至少该时长，剩余时间不足就结束请求。SDK/适配器切换及任务恢复不应构成隐式二次重试；作用于游戏的工具仍由回执和效果状态约束。参考 [OpenAI Rate Limits](https://developers.openai.com/api/docs/guides/rate-limits)、[Claude Rate Limits](https://platform.claude.com/docs/en/api/rate-limits)。

Minecraft Java 26.3 继续固定 **777 / 5023**。本次实际核对 GitHub API：minecraft-data #1301 与 node-minecraft-protocol #1538 均 open、未合并，头提交仍分别是 924e26d6b3bb8f97a5d1e73d6190b09879c2e1e2 和 a1a33809c49553e544a7efd3d8bc03eb0867f4ab。锁定依赖查询 26.3 无数据。读取前者固定 protocol.json 的实际 SHA-256 为 13a10695aa1ed3604ed674ce8fdc8a759f48118714eab98644e685a3d1960727。登录压缩、登录确认和配置结束的 packet ID 在各自阶段和方向均为 0x03，其中压缩带 VarInt threshold，另外两种无字段。该子集目前仅有独立字节 fixture。参考 [协议数据 PR](https://github.com/PrismarineJS/minecraft-data/pull/1301)、[协议库 PR](https://github.com/PrismarineJS/node-minecraft-protocol/pull/1538)、[固定协议文件](https://github.com/PrismarineJS/minecraft-data/blob/924e26d6b3bb8f97a5d1e73d6190b09879c2e1e2/data/pc/26.3/protocol.json)。

跑完整生产观察仍需可靠的注册表同步、身体与 PLAY projector，以及来自独立来源的字节证据；该子集不授权控制。五个未证实 item component 继续拒绝受影响包，保持原始 relay 透传。

工具配对逐字段核过官方文档与 SDK 示例。Chat Completions 发 assistant.tool_calls 和独立 role=tool 消息，以 tool_call_id 回答原 id。Messages 则在 assistant content 发 tool_use，在紧随其后的 user content 开头发 tool_result，使用 tool_use_id。规范历史在序列化前检查紧邻、无重复、完整配对，并在截断响应时拒绝派发。在实际注入 transport fixture 中验证这两种请求形状。参考 [OpenAI Function Calling](https://developers.openai.com/api/docs/guides/function-calling)、[OpenAI Node Runner 源码](https://github.com/openai/openai-node/blob/2442a0ca8a934aa4b41fe1c797717e4713568739/src/lib/AbstractChatCompletionRunner.ts)、[Claude Tool Results](https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls)、[Anthropic TypeScript SDK 示例](https://github.com/anthropics/anthropic-sdk-typescript/blob/3edf5ebe90b1b40a5ed3b065139b3c7727c88b01/examples/tools.ts)。

流式合同另外核对了官方 SDK 源码。OpenAI 请求 `stream_options.include_usage` 后，普通 chunk 的 `usage` 可以是 null，最后的统计 chunk 单独携带 usage 与空 choices。Anthropic 的每个工具块需要按索引拼接 `input_json_delta`，并收到该块的 `content_block_stop` 才能进入执行候选。加入对应正反离线样本。线上配置必须显式提供模型 ID，避免把夹具占位符当成可用模型。参考 [OpenAI SDK 类型](https://github.com/openai/openai-node/blob/2442a0ca8a934aa4b41fe1c797717e4713568739/src/resources/chat/completions/completions.ts)、[Anthropic 流式事件示例](https://platform.claude.com/docs/en/build-with-claude/streaming)。

压缩帧的独立离线样本也核对了 PrismarineJS 固定上游实现。内层先写原始 body 字节数，再写 zlib 内容，外层 Packet Length 统计整个内层。旧样本把两类长度互换，已更正。观察器在缺少压缩协商证据时报告 `unknown`，仅按显式未压缩假设形成低可信的帧元数据。无法确定边界或丢帧时，两个方向均停止解码，各自重新锚定才恢复。参考 [固定压缩实现](https://github.com/PrismarineJS/node-minecraft-protocol/blob/a1a33809c49553e544a7efd3d8bc03eb0867f4ab/src/transforms/compression.js)、[固定 framing 实现](https://github.com/PrismarineJS/node-minecraft-protocol/blob/a1a33809c49553e544a7efd3d8bc03eb0867f4ab/src/transforms/framing.js)。

Node 子进程 IPC 的 `send()` 返回 false 可能只是原生发送队列积压。Supervisor 仍等待对应响应，并按发送回调错误或请求期限结算，避免把已经入队的请求报成失败再引发重复派发。真实队列拒绝、丢观察证据和开关权限继续分别报告。参考 [Node.js child_process.send](https://nodejs.org/api/child_process.html#subprocesssendmessage-sendhandle-options-callback)。

运行时识别 Node 内置 fetch 可携带的部分 Undici 瞬时错误码，如连接超时和 socket 断开。它们与可重试 HTTP 错误共用预算，TLS 证书错误不重试。夹具通过替换 fetch 校验恢复与拒绝分支，无外部网络调用。参考 [Undici 错误合同](https://github.com/nodejs/undici/blob/5d7f657451f7b813d33513b4a1c46f923db63113/docs/docs/api/Errors.md)。

多模态字段也按官方合同核对。Chat Completions 用 `image_url.url` 携带图片 URL 或 data URL。Messages 用 `image` block，data URL 拆成 `base64` source 的 `media_type` 与 `data`，普通 URL 用 `url` source。两个 serializer 共用无截图的输入夹具。参考 [OpenAI Chat Completions 图片字段](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)、[Anthropic TypeScript SDK 图片类型](https://raw.githubusercontent.com/anthropics/anthropic-sdk-typescript/3edf5ebe90b1b40a5ed3b065139b3c7727c88b01/src/resources/messages/messages.ts)。

## 26.3 PLAY 只读接线复核

重新核对官方发布说明、两个 PrismarineJS 开放 PR 和上述固定 `protocol.json`。复算协议文件 SHA-256 与上次一致。客户端发来的位姿包和服务端位置修正分开处理。26.3 的确认包除 ID 外还带解析完成后的绝对坐标与朝向，离线投影只发布与绝对修正互相印证的锚点。相对修正与后续客户端移动会使旧锚点不可继续当作当前位置。测试使用独立构造的字节，没有使用真实客户端抓包。[Mojang 26.3 发布说明](https://www.minecraft.net/en-us/article/minecraft-java-edition-26-3) [PrismarineJS minecraft-data #1301](https://github.com/PrismarineJS/minecraft-data/pull/1301) [node-minecraft-protocol #1538](https://github.com/PrismarineJS/node-minecraft-protocol/pull/1538) [Mineflayer 26.3 teleport confirm #4125](https://github.com/PrismarineJS/mineflayer/pull/4125)

固定候选表中的 PLAY 子集如下。包 ID 仅在所属方向和阶段有效。

| 方向 | ID | 领域 |
| --- | --- | --- |
| 服务端到客户端 | `08`, `26`, `56` | 单方块更新、区块卸载、区段方块更新 |
| 服务端到客户端 | `49`, `78` | 自身位置修正、重新进入配置阶段 |
| 客户端到服务端 | `00`, `1e`–`21` | 确认位置修正、位置或视角更新、移动标志 |

区段记录的候选表写作 VarInt。MCProtocolLib 实现使用 VarLong，低 12 位为局部 x/z/y，高位为状态 ID。当前解码采用两类编码在合法数值范围内一致的无符号子集，并支持超过五字节的记录，限制状态 ID 为非负的 31 位整数。用长记录和负区段坐标验证位布局。这项互证仍属于候选协议证据。[固定的 MCProtocolLib 实现](https://github.com/GeyserMC/MCProtocolLib/blob/2217a297db13cf15808008acf41a6229b8576090/protocol/src/main/java/org/geysermc/mcprotocollib/protocol/packet/ingame/clientbound/level/ClientboundSectionBlocksUpdatePacket.java)

保留既有四模块 registry 和三维身体合同。新增的只读投影消费已知 phase、压缩状态及注册表世代下的有序帧。丢帧或重新配置后退役旧投影，完整区块包当前会使旧几何缓存失效。默认播放命令不加载注册表，方块状态 ID 缺几何证据时保留 unknown。原始 relay 的 sidecar 到生产投影、26.3 注册表/区块基线、连续身体位姿和 Windows 输入校准仍待接入。完整区块尤其需要核对灯光掩码与区段解码，保留独立于本子集的版本和证据。[PrismarineJS prismarine-chunk #334](https://github.com/PrismarineJS/prismarine-chunk/pull/334)

复核 Windows helper 源码时核对了两个独立回执。BindWindow 证实 PID/HWND，GetWindowState 才读取前台和可见性。Node driver 现在等窗口观测验证后才允许输入，查询失败、换绑或较早查询迟到的回复都不能维持旧的输入资格。验证使用 FakeHelperTransport。

## 26.3 局部区块、聊天和库存复核 · 2026-11-24

回环使用固定候选协议数据中的 `map_chunk`、`set_player_inventory`、`system_chat` 和服务端接收的 Chat/Command。抽取经过验证的局部碰撞列，整个包通过长度检查后才发布状态。方块实体、动态注册表、完整物品组件和复杂聊天 NBT 仍未启用。命令数据仅用于校验已知字节边界，观察器不解析或发布命令文字。[固定 26.3 schema](https://github.com/DallasCarraher/minecraft-data/blob/924e26d6b3bb8f97a5d1e73d6190b09879c2e1e2/data/pc/26.3/protocol.json)

区段部分与两个公开实现互证。新版按容器尺寸推导打包长整数个数，区段开头读取固体和流体计数。使用明确的维度布局，限制尺寸与可见体积。校验正负坐标列、单值 palette、卸载、缺失库存组件和截断包。此证据只覆盖候选区块子集。[PrismarineJS PaletteChunkSection](https://github.com/PrismarineJS/prismarine-chunk/blob/7d9f6f3bd6aaaf30e52c207111bb1a98ee9202fc/src/pc/common/PaletteChunkSection.js) [MCProtocolLib MinecraftTypes](https://github.com/GeyserMC/MCProtocolLib/blob/3fbc5a07a364c2f6882d7f2d1e0b400ee2770c0d/protocol/src/main/java/org/geysermc/mcprotocollib/protocol/codec/MinecraftTypes.java)

原 18 个知识样本全部通过 hash 检查和临时 SQLite 导入。新增 11 个 tag 与 1 个 predicate 引用，全部固定到原 `26.3-data` 提交。扩展样本共 30 个文件、3,344 条事实，样本内必需引用已闭合。重复发布使用同一 release `e306d0e635f94d7dd09f8d73fdce3874ed8f7ffd24f78dcf871feaf9ced92bf7`。本轮只提交来源和哈希记录。[扩展核验证据](26.3-evidence-recheck-2026-11-24.json)

### 维度、生命周期与区块复核

重新获取固定 schema 并复算 SHA-256。CONFIGURATION 下行 `0x07` 读取 `minecraft:dimension_type` 的有序条目，仅提取可证的 `min_y` 与 `height`。PLAY 的 `0x32`、`0x54` 与 `0x6a` 分别解析进入世界、复活及自身死亡证据。`map_chunk` 的方块实体按本地 x/z、短整型 y、类型 ID 和可选匿名 NBT 确定边界，其内容不发布。证据来自固定源码和独立构造的字节，仍标为候选。[固定 schema](https://github.com/DallasCarraher/minecraft-data/blob/924e26d6b3bb8f97a5d1e73d6190b09879c2e1e2/data/pc/26.3/protocol.json)
