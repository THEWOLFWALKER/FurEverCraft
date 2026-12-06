# 显式跨进程模型轮续接（基线 `f16a903`）

状态：**done-limited**（离线、受限工具、安全裁剪；不恢复完整会话）。构建后启动两个独立 Node 进程，先后持有同一文件 SQLite，走正式 Fastify/ControlService；`allowModelNetwork:false`，只用 canonical OpenAI adapter 的注入 transport 和 append-only fixture sink，无真实世界或输入。另有 attach 通过 HTTP 打印原回执 ID/hash 并发起显式续接的用例，无需读取数据库。

- A 的 `place_one` 真正写一次 fixture sink，已经形成可信 tool call/result 配对；后续 provider completion 失败，旧公共回执为 `unknown / model-turn-incomplete`。同请求重放精确返回旧回执，改请求正文同 ID 冲突。
- 正常交接后 B 的新 provider 决策收到有限历史配对和新的操作员消息，不恢复进程内 session。B 以全新工具 ID 尝试 placement 时，服务端 tool execution admission 拒绝；`get_inventory` 被实际执行，provider 看见返回的计数；独立 sink 仍仅一笔。单次 claim，重放新请求仍只是回执。
- SQLite v9：v8 readonly 不迁移，writer 备份并一次升级；按稳定账号/服务端/世界/维度 + 当前活动 goal revision + 原 request ID/hash + owner 比较并消费；晚到写/错误 owner/hash 不可升级；同修订 scheduler/显式绑定普通 message 不可绕过 hold，目标更新不受旧 row 阻碍。
- 记录范围：有限大小、严格 codec；仅包含确认的 planar `place_one` 坐标/状态和新鲜 `get_inventory` 计数，使用生成的配对 ID；不存 provider 原文、原 tool ID、任意 args/results/错误或新旧用户消息。HTTP/CLI/receipt/trace 只返回固定结果，任意 opaque provider 哨兵未进入相应 SQLite/响应；恢复轮只放行 `get_inventory`，无写授权。
- 命中适用 execution 的取消只撤销尚未 claim 的历史并维持原 execution 取消语义；claim 后的独立只读决策不是该 execution，不会因取消它而一起取消。全局 pause/stop 调用 abort，目标修订与身体世代变化由 provider 回包前后的 revision/context fence 拒绝迟到结果。独立进程闸门用例分别等待 B 的 provider 真正进入 await、执行正式 HTTP `pause`/`stop`/`goal.revise`，再让无视 abort 的 transport 返回；实际 HTTP 和独立只读 SQLite 一致为 `rejected/model-continuation-failed`，而不是 `completed`。身体世代迟到围栏另外由源码审查覆盖。暂停目标、改变 scope/revision、未知效果、损坏历史不可恢复；sink 后半对崩溃与配对后、候选提交前崩溃保留无历史的 open hold，下一 owner 拒绝不干净的 interlock。SQLite 已 clean 但文件 owner 未交接而进程死亡时，B 可按既有规则回收 stale lock，但不允许恢复 checkpoint。
- SQLite `UPDATE` 触发器故障下 pause/stop/cancel 仍走原安全路径，并以不确定报告阻止恢复；正式 quit 下 seal trigger 或 deferred FK 提交错误，HTTP、只读 DB receipt、持久事件、live 订阅/ring 只有 unknown，interlock uncertain；正常 quit 订阅只接一条已提交事件。SQLite 提交与 OS close/unlink **不是**同一个原子操作；不保证任意 OS 失败后的 quit receipt 与即时响应一致，也不保证操作员删除 lock 后能识别先前缺少 orderly handoff。

## 可证伪结果

- 初始 RED：正式 HTTP DTO 拒绝 `checkpoint`，而非 `unknown/model-turn-incomplete`。
- 安全 RED：结果透传时 fixture 的 opaque 初次 provider 异常进入 `result_code`；invalidation SQL 故障未完成所需安全操作；seal 故障出现 HTTP unknown 与独立只读 receipt.completed；deferred COMMIT 故障 live 先见 accepted 再见 unknown；锁释放前进程退出原 B 调用 provider 两次、错误续接。
- 对应定向 GREEN：四项 seal/COMMIT/live/stale-owner 回归（Node 22.23.4）通过；`npm run typecheck`、`npm run build` 通过。全套统计见 [当前进度](../../../PROGRESS.md)。

未验证真实 Minecraft/26.3、Windows 原生输入、外部 provider API 或任意工具/opaque provider session 恢复。该功能不是自动任务重放，也不授予新一轮写入。
