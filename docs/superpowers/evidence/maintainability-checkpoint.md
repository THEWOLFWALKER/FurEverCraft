# Astra 维护性复盘 · `41c7729`

这页记录已采用的决策与后续改动边界，不是新验收。Astra 只读复盘未重跑套件；历史结果以对应证据的基线和夹具限制为准。

## 三项实际决策

1. **Web 在消费边界统一计数，不统一线格式。** HTTP status 保持 `executions` 标量；SSE 保留 `executions` 分页数组，另带 `executionsTotal`。App 接收快照时将独立总数归一为状态计数，不从页长推算。有效快照可恢复读数，包括已知 `0`，但不能解除 pairing 门禁或把 HTTP 写就绪设为真；已打开的 Stop 确认同样禁用。[Web/SSE 回归证据](web-executions-sse.md)。
2. **RC2 报告写失败不跳过进程回收。** 即使日志写入失败，也经 `finally` 清理；只处置本次 launcher 拥有的子进程，并观察其是否实际退出。收到正常退出回执且子进程成功退出才记 `STOP_OK`；请求终止后观察到退出记 `STOP_FORCED`，不算 clean；未能确认则记 `STOP_UNCERTAIN`。保留状态，不清锁，不按进程名杀进程。[RC2 构建与清理证据](../../../packaging/windows-offline/rc2-verification.md)。
3. **不另开泛化重构。** 只在下一次相关功能改动中，先用跨入口、可证伪的回归钉住出错条件和外部结果，再按需提取覆盖该问题的最小状态转换或明确唯一生命周期 owner；不为两处相似代码另造通用状态机，也不把提取本身当作验收。

| 决策 | 权威与生命周期 owner |
| --- | --- |
| 产品、硬边界、当前状态 | [AGENTS](../../../AGENTS.md)定执行边界；[handoff](../../design/v0.3-implementation-handoff.md)及 L1/L2/L3 定设计合同；[PROGRESS](../../../PROGRESS.md)是唯一当前状态。 |
| 作用域、身体、观察 | [context 合同](../../../src/contracts/context.ts)区分身体上下文、稳定作用域与执行上下文；[身体合同](../../../src/motor/contracts.ts)与已接入的 BodyAdapter 提供观察证据，[ToolRouter](../../../src/agent/router.ts)围栏 epoch/context/freshness。[client-offline](../../../src/bridge/client-offline.ts)只承载 relay 和候选诊断，不拥有控制资格。 |
| 启停、目标、模型和动作 | [Runtime](../../../src/execution/factory.ts)拥有启动、回收及 store/锁释放；[scheduler](../../../src/autonomous/tasks.ts)拥有唤醒、暂停和代次；[AgentLoop](../../../src/agent/router.ts)/[ProviderSession](../../../src/providers/session.ts)串起模型轮与目标版本。模型动作走 ToolRouter → Executor → [ActionGateway](../../../src/execution/action-gateway.ts)/[EffectCoordinator](../../../src/execution/effect-coordinator.ts)，不能从 provider/fixture 绕过结算写入。 |
| 控制回执、记点 | [ControlService](../../../src/control/service.ts)拥有命令作用域、回执/重放及目标 CAS；HTTP/Web/CLI 不另造状态。记点由 Router 围栏目标版本和观察/写入作用域，经 MemoryService 写 store；进程内检查不等于跨进程原子 CAS。 |

**跨入口哨兵。** [采石 HTTP](../../../tests/integration/quarry-task.test.ts)覆盖 pickup/no-pickup、无锚点、修订/断连及不重复派发；[SQLite 重开](../../../tests/integration/quarry-reopen.test.ts)用独立模拟接收端观测零重派，仅有序关闭，不证明崩溃或模型续轮。[记点准入](../../../tests/unit/remember-admission.test.ts)覆盖版本/作用域冲突；[正式 CLI/HTTP 候选诊断](../../../tests/unit/p24-round4-cli.test.ts)和[未解析作用域拒写](../../../tests/unit/assembly-review-regressions.test.ts)不证明 Web/独立 CLI 展示候选代次；[Web/SSE](web-executions-sse.md)覆盖实际 App 输出、未知计数和重启围栏，不是浏览器验收。[阶段 4](stage4-sse.md)已有真实 TCP 慢读/恢复离线证据，不沿用旧快照的未完成结论。

**先后顺序。** ① 当前仅审聊天 `accepted ≠ effect`：从正式入口定位发送回执和独立效果证据；无后者不升级为 confirmed，尚无修复结论。② 记点最终读取→写入跨进程 CAS，需版本条件写/事务与真正竞争者；区分回执恢复与跨进程模型续轮，另补跨轮 provider 失败证据。③ [workspace](../../../tests/unit/workspace-tools.test.ts)先隔离目录错误、补访问条目/元数据预算，再评估异步、TOCTOU 和正式工具接线；[知识缓存](../../../tests/unit/knowledge-p19.test.ts)保持有界 FIFO（非 LRU），缺默认/异常配置与逐出证据时先补验证，不凭复盘声明修复。

**明确不改。** 不用重构代替现有入口哨兵，不增第二 bot、Mod/注入、内存读取或服务端组件；原版 Java 客户端仍是唯一身体。候选/模拟/注入夹具不升级为物理效果、真实 26.3 或生产可用；scheduler wake 非完成，terminal recovery 非续模型，有序重开不等于跨进程全局幂等。不碰 Windows 包；RC1 禁用，RC2 仅内部，真实 Windows/断网及浏览器验收未运行。后续按[委派与审查规则](../agent-review-policy.md)执行。
