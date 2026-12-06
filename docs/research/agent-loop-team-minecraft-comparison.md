# 玩家 Agent：循环、团队与 Minecraft 任务的架构对照

范围：按固定提交读取公开源码，未启动上游项目，未运行 Minecraft 或模型。以下为设计借鉴和拟验收条件，不是 FurEverCraft 已有能力或上游实机效果声明。

| 来源与代码位置 | 核实到的机制 | 在单个原版玩家中的取舍 |
|---|---|---|
| [OpenClaw 的 Agent Loop](https://github.com/openclaw/openclaw/blob/20481eb41642bb6bd581635a02f98e4f6d256dfe/packages/agent-core/src/agent-loop.ts) | 循环引用 steering checkpoint 和重复工具批次保护；工具执行前检查 abort。 | 借鉴在工具之间处理新目标与停止、发现无进展后退出。不用“同工具调用了多次”替代世界效果证据：连续走几步可能合理；过期动作不能因换了调用 ID 又获授权。 |
| [OpenAI Codex 的子代理入口](https://github.com/openai/codex/blob/ae5fc446f809fca463a3dad1eb4981f42117474f/codex-rs/core/src/tools/handlers/multi_agents/spawn.rs#L66-L91) | 选择子角色，计算创建深度并拒绝超限。 | 团队成员可以提案、查知识或复核，不能各自拿输入端口；角色、期限、共享预算和可调用工具须显式。先用单规划器建立基线，有效果再引入第二模型调用。 |
| [Voyager 主任务循环](https://github.com/MineDojo/Voyager/blob/55e45a880755d0c8c66ca7fb5fe7962ac8974f89/voyager/voyager.py) | 以课程代理、行动、评审和技能管理分工；子目标有尝试预算，更新进展。 | 借鉴任务分解、失败经验与技能复用，不执行模型生成的任意游戏代码；成功判据来自独立观测，不来自评审模型投票。 |
| [Mindcraft 消息处理](https://github.com/mindcraft-bots/mindcraft/blob/e1c1fc3ffa481506c2445fc639e16dba504b5920/src/agent/agent.js#L233-L362) | 消息进入有命令预算和中断检查的响应循环；配置也可取消次数限制。 | 游戏聊天、操作员命令和自主唤醒明确区分；停止优先于未派发的旧动作。不要照搬无限轮次或多个独立玩家身体。 |

另参见 [LangGraph 的 checkpoint 与中间写入](https://github.com/langchain-ai/langgraph/blob/1947e3b58703d9a1f62db6a29af3376c44ad0c25/libs/checkpoint/langgraph/checkpoint/base/__init__.py#L200-L344)、[Agents SDK 的运行状态](https://github.com/openai/openai-agents-python/blob/f5b9a6e8a1efd5d8fe8f3407ac1bce84775ae158/src/agents/run_state.py#L854)。会话历史、任务进度、外部动作回执应能分别解释。恢复决策不等于重放键鼠。

## Astra 本地静态核对（01dec52；不含阶段 5 在途变更）

- [模型轮次](../../src/providers/session.ts)结束、[目标调度器](../../src/autonomous/tasks.ts)被唤醒、[执行器](../../src/execution/runtime.ts)结算技能是三件事。无可信观察时 factory 可在 wake 回调直接返回；`scheduler.woke` 不证明模型被调用。模型返回一段文字也不证明目标完成。
- [规范模型入口](../../src/agent/router.ts)串行处理同一 transcript；排队者等待上一轮后才检查取消。无进展 watchdog 是单个执行的限额，不是跨轮目标总预算。
- 正式装配只有一个 Executor，但 Router 的默认 owner 与角色权限不是一回事。当前未接入运行时 team。若将整个 Runtime 暴露给将来的协作者，就会同时暴露桥和存储；不是已发现远程绕过。
- 仲裁器按资源集合交集拒绝冲突。[导航与聊天声明](../../src/skills/registry.ts)的资源不相交，不能由此推出聊天输入框打开时一定不会派发移动。先以独立输入接收端测单身体模式互斥，不为此创建第二个身体。
- 优先让调度可区分未调用模型、决策已结束、等待观察和目标已验证完成；其次做只读查询、带目标版本的提案、唯一身体执行的窄接口。角色系统暂不作为默认功能。

## 最小离线验收建议
- 在“采石→记地点→返回”的一次推进中发出新目标，独立输入接收端在撤权后不能再收到旧目标的新派发。
- 同一障碍重复尝试、无可信新观察时，应在有界预算内停下来说明原因；不能靠拆成新请求重置预算。
- 规划与评审产生相反建议，或同一建议迟到两次，仍只有一个执行者可以派发；无独立库存变化不能记采集成功。
- 中途重开文件库：目标进度可恢复、动作效果可查询、未确认的输入不重复发送。用单角色/多角色对照检查是否真的提升完成率，而不是只增加调用成本。
