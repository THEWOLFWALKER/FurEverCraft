# Minecraft 能力查询：纯转发连接反例

`done-limited` · 在真实的本地 TCP relay（无游戏引擎）中关闭 `observeCandidate`，先断言客户端发送的握手字节原样到达本地上游，再查现有 HTTP observer 状态。RED：TCP 转发已成功，但返回 `actual.reason: no-relay-session`。GREEN：返回 `actual.state: unknown` / `reason: no-candidate-session`，候选状态 `disabled`；姿态、库存、世界、UI 仍均 `unknown`，效果不可用且无控制资格。`no-candidate-session` 不表述 TCP 通断；独立入口和启用候选后的断连断言也同步检查新原因码。

Node 22：`npm run typecheck`、`npm run build`、`git diff --check` 通过；`npm exec --offline -- vitest run tests/unit/mc-readiness.test.ts tests/unit/p24-round4-cli.test.ts tests/unit/candidate-play-session.test.ts tests/unit/version-profile.test.ts --maxWorkers=1 --minWorkers=1` 17/17。未运行真实游戏或外网，未发布或提交。
