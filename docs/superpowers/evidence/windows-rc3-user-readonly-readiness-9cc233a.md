# Windows RC3 用户回报与只读游戏接入核对 — `9cc233a`

## Windows RC3：done-limited（用户实跑）

只读检查归档的 CRC 与四个 UTF-8 报告，没有解包、复制原文进仓库或上传。报告共有一份仅 `PREFLIGHT_OK`，三份依次为 `PREFLIGHT_OK → START_OK → DOCTOR_OK → SMOKE_OK → STOP_OK`。按用户提供的 RC3 来源，证明其 Windows x64 环境下便携 Node v22.23.4 / ABI 127、better-sqlite3 11.8.1 内存查询，以及完整的本机合成回环、诊断、模拟采石库存确认与正常关闭。菜单 `2` 的独立诊断运行、具体使用哪个菜单入口、运行时网络物理状态、Defender/组织策略及 Minecraft 26.3 游戏版本均不能从报告证实。报告也不是安装包哈希日志；原独立 [RC3 交付校验](windows-offline-rc3-1dc38b4.md) 不变。

## 入口与边界

| 入口 | 目前实际提供 | 不提供 |
|---|---|---|
| RC3 菜单、源码 `serve --loopback-player` | 合成身体、脚本模型、本地回环与假输入；RC3 只验证这一类路径 | 真实客户端/服务端、真实游戏库存、workspace note |
| `bridge --mode inspect` / `fixture` / `play-replay` | 静态配置报告（不连接）、回环 echo、已拆帧的离线候选样本回放 | 真实游戏观察 |
| `bridge --mode live` / `service` | `live` 明确拒绝；`service` 是显式 upstream gate 下的中继诊断 | 不是给玩家的 26.3 live 状态入口 |
| `serve --profile client-offline` | HTTP 控制仅 `127.0.0.1` 且需配对；默认无 upstream。显式 gate 下可用外置回环 relay，默认 relay `25566`，不是默认 HTTP `3000`；只读诊断可报告中继状态及脱敏候选元数据 | 可信姿态、物品栏、方块、UI、稳定自身份；`observationReady=false`、`inputsEnabled=false`、`arm` 拒绝 |

[CLI](../../../src/cli/main.ts) 与 [client-offline](../../../src/bridge/client-offline.ts)：模型网络默认关闭、与 upstream 分离，需要独立显式配置；启用 OS input 或 screen capture 在 client-offline 被拒绝，Windows helper dry-run 不解锁。候选观察需显式 upstream + `observeCandidate` 才能启动，不是默认能力。 [原始 relay](../../../src/bridge/relay/raw.ts) 转发字节（可选首握手地址改写），观察是副本；收到流量不等于能解释。 [候选解析器](../../../src/bridge/observer/candidate-play.ts) 在不支持的握手/登录（含加密请求）进入失败态；candidate 不能为受保护会话恢复 PLAY 内容。即使样本得到锚点，也始终标 `synthetic`、`controlEligible:false`，不接 Runtime BodyAdapter；失效/断连不能继续使用旧锚点。普通单人整合服的正常玩法没有现有外置 relay 路径。

## 决策与可证伪验收

**blocked-external / not-done：** 没有仅缺包装的生产级可信只读游戏入口。不建议用户启动游戏、开 LAN、关认证/加密、改服务端安全设置。下一开发包先选定安全授权的只读观测来源（不绕过或削弱原版认证），补齐真实版本证据、字段可用性和 provenance、会话与新鲜度围栏；在此之后再打包配对回环的 Windows 只读入口。验收至少证明：真实版本/来源可核对；操作者手动动作带来一个可重复的、有来源的读数变化；错误版本、无证据、断连或过期保持 unknown；model network/OS input/capture 仍关；报告无原始流或秘密。只读不等于必然拥有可用的世界观测。

## 本轮定向验证

Linux Node v22.23.4、`UV_THREADPOOL_SIZE=1`、单 worker：build、serve/bridge help、关闭上游的 `bridge --mode inspect` 退出 0；候选生命周期/加密拒绝与 CLI fixture/真实回环 IPC 隔离、断连围栏 **5 passed**（7 项因名称过滤未运行，非平台 skip）。没有启动游戏、下载材料、运行 Windows 或更改任何门禁；Windows 结论来自用户回报而非本轮 Linux 命令。用户说明见 [Windows RC3 用户回报与下一步](../../user-testing/windows-rc3-user-followup-9cc233a.md)。
