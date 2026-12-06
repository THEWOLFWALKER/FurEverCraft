# Web 执行总数与 SSE 恢复

- **合同：** HTTP `/api/v1/status` 保留 `executions` 标量；SSE 保留 `executions` 分页数组并另传作用域内的 `executionsTotal`。已知为零显示 `0`；作用域未解析、关闭或当前读取失败显示 `—`，不从分页猜测总数。
- **顺序与权限：** App 接受新快照后丢弃此前在途 HTTP 刷新的成功或失败；已落地的读错可由有效快照清除，无须新的 HTTP 请求。命令失败单独显示，不抹去有效读数。快照不是写授权：已显示的配对提示不会被 SSE 清除；重启或 HTTP 读失败后，写控件仍需 HTTP 状态恢复。服务器始终独立校验写权限。
- **回归证据：** [App 集成](../../../tests/integration/web-executions.test.tsx)用实际回环 HTTP/SSE 和组件输出验证新 boot 快照先于旧 HTTP 200/500/401、旧读错先落地再由快照恢复、401 保留配对与禁写、命令失败不影响读数。[服务端集成](../../../tests/integration/sse-restart.test.ts)验证分页与总数、已知零、未解析作用域、读错和关闭。初始红测观察到 SSE 缺字段及旧响应污染；追加验收的旧失败围栏未另造红灯，实际红灯是已落地的读错挡住快照读数。补充红测中的按钮定位错误是夹具问题，不计为产品失败。
- **复现：** Node 22.23.4，`npm exec -- vitest run tests/integration/web-executions.test.tsx tests/integration/sse-restart.test.ts tests/integration/server.test.ts tests/integration/sse-slow-reader.test.ts tests/unit/web-presentation.test.ts tests/unit/web-sse-resume.test.ts --maxWorkers=1 --minWorkers=1`，再串行运行 `npm run typecheck`、`npm run build`、`npm run test:web`。定向矩阵 6 文件、29/29 通过，应用与 Web 类型检查及构建退出 0。补上已打开的停止确认同样遵守写门禁后，3 项 App 回归与 Web 构建再次通过。
- **边界：** Node 夹具模拟 React Hook 调度与 EventSource 投递，未启动浏览器；不代表浏览器交互、视觉验收或全量回归。Windows RC1 禁用，不以这次 Web 验证解除禁用或替代 Windows 实机验收。
