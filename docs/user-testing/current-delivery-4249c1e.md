# 当前交付说明（源码基线 `4249c1e`）

状态：**done-limited**。这是给用户的离线测试入口与边界摘要，不是实时服务承诺，也不替代历史证据。

## 先分清两种交付物

### Linux 源码验证（当前 HEAD）

适用于仓库源码、Node 22 和本机 127.0.0.1 合成夹具。不能据此声称真实 Minecraft、真实 Java 客户端、Windows、原生输入或外部模型可用。

```sh
npm ci
npm run build
npm run serve -- --loopback-player --no-pairing
# 另一个终端：
npm run cli -- attach --url http://127.0.0.1:3000
```

- `--no-pairing` 只适用于受控 loopback 演示；普通/持久化服务应保留 pairing。
- 默认端口是 `3000`；默认数据库是 `:memory:`。持久化实验必须使用独立文件路径，不要并发共享。
- attach 中输入 `status`、`message walk 0 3`、`executions`；`accepted` 不等于已送达，最终结果以执行/效果/观测为准。
- 身份必须有可解析的 account/world/dimension scope 才能写入目标或记忆；scope 未解析时应得到拒绝，而不是伪造 `0`、原点或空背包。
- provider 网络、Minecraft upstream、OS input、screen capture 默认关闭；本交付没有真实客户端身体。

### Windows x64 RC3

RC3 是仓库外的独立内部测试包，来源提交 `1dc38b48b549d96798fb4c972e90d2593e37affc`，ZIP SHA-256：

`5558d7e5f0122afc5254d44811df73438d39e7ea5d8d5e5e91d5e2737f7e4327`

RC3 **不包含 workspace note**，也不是当前 `4249c1e` HEAD 的打包结果。Windows 双击、便携 SQLite、Defender、组织策略和断网运行在本环境未实测；应按 [Windows 离线手册](windows-offline.md) 验收，不要把 Linux 结果当作 Windows 结果。

## Workspace note（仅 Linux/source-only）

它不是 Web UI 功能，也不进入普通消息、scheduler、resume、durable receipt 或重启 replay。必须显式从 stdin 提供一份短暂的本地参考笔记，并绑定完整稳定 scope：

```sh
printf 'activity: explore\n' | npm run serve -- \
  --loopback-player --workspace-note-stdin \
  --note-server-profile simulated \
  --note-account <account> \
  --note-world <world> \
  --note-dimension overworld
```

硬限制：paired loopback only（不可用 `--no-pairing`）、严格 UTF-8、非空、无 NUL、最多 4096 bytes、5 秒 stdin deadline；不接受路径、URL、glob 或宿主文件读取。固定结果只有 `explore`、`gather`、`unspecified`。认证的 attach/HTTP 命令为 `workspace consult` 与 `workspace cancel <consultId>`；取消/停止/暂停/作用域或 body epoch 变化会围栏该咨询。没有笔记、scope 不完整、未配对、外部 provider/network 或重启后，不应声称 workspace consult 可用。

## 身份、body、provider 与结果含义

- **身份**：稳定 scope 由 server profile、account、world generation、dimension 组成；缺任何一项即 unresolved，写入应拒绝。
- **body/观测**：synthetic fixture 只能证明合成链路；stale、gap、epoch 变化或 scope 不一致保持 unknown/ambiguous，不升级为成功。
- **provider**：普通离线 provider 是 fixture/scripted；网络 provider 必须显式开启 network gate 和凭据。本包没有调用外部 provider。
- **成功**：仅在允许的 fresh observation、正确 scope/epoch、有效 action receipt/effect 下报告 confirmed；`accepted`、`prepared`、`unknown`、`ambiguous`、`partial` 各自保持原状态，不可当作成功。
- **拒绝**：未配对、CSRF/权限错误、unresolved scope、stale/gap observation、能力 gate 关闭、身份或 epoch 不匹配都应 fail closed。
- **未知/歧义**：动作可能已派发但没有可验证回执时，保留 `unknown`/`ambiguous`，不要重发来“确认”。

## 用户报告与秘密

报告 Git SHA、入口/profile、Node/ABI、内存库或独立测试库、脱敏阶段码/错误码、预期/实际和关闭结果。不要上传 pairing code、bearer、cookie、CSRF、API key、聊天正文、原始 SQLite（含 WAL/SHM）、trace、完整终端日志、绝对路径或启动 JSON。需要重复实验时使用新的独立 DB 和新的配对凭据。

## 已知未完成/外部门槛

真实 Minecraft Java 26.3 observer/codec/corpus、真实客户端身体、Windows helper/OS input、外部 provider、全量 Windows/Defender 验收仍不是本地离线证明范围，保持 `blocked-external` 或 `not-done`。受限 checkpoint/read-only continuation 已由 [model-turn-checkpoint-f16a903](../superpowers/evidence/model-turn-checkpoint-f16a903.md) 验证为 `done-limited`；完整 opaque/provider transcript continuation 仍为 `not-done`。不会因 synthetic fixture 或 RC3 包而升级。

相关证据：

- [workspace note](../superpowers/evidence/workspace-note-ae34632.md)
- [最终离线/Web](../superpowers/evidence/final-post-workspace-456c33a.md)
- [浏览器 E2E](../superpowers/evidence/web-e2e-post-workspace-1866ae2.md)
- [Windows RC3](../superpowers/evidence/windows-offline-rc3-1dc38b4.md)
