# Doctor：只读文件诊断与服务端诊断

**准备基线 `70a67e3`；整合验证起点 `7d56434` 加工作树 doctor 改动。** `done-offline` 仅指诊断，不是外部能力验收。 [CLI](../../../src/cli/main.ts) 的 `doctor --db <path>` 直接使用 SQLite 只读、文件必须存在及 `query_only`，在读取事务里汇总，不装配 Runtime、拿 runtime owner lock、迁移或结算回执。无 `--db` 仍探测临时 profile；`attach doctor` 汇总其连接服务的 capabilities/status/provider；授权 `GET /api/v1/doctor` 仍读取正式 Runtime，不改变认证。新临时库由 `serve` 创建，经 `attach shutdown` 正常关闭后再发布知识，见 [README](../../../README.md)。

[报告实现](../../../src/diagnostics/doctor.ts) 声明 `source` 和 `countScope: "database"`。表读成功才报告 `0` 或其他真实总数；失败为 `null`，各项独立读，空 effects 组 `{}` 与读取失败 `null` 不混用。文件模式无法确认 live provider/session；模型元数据读取失败时授权 HTTP 保留其余诊断，模型/网络标 unknown，不返回异常原文。只读聚合及活动知识覆盖不导出全库 trace。

**红→绿。** [CLI SQLite 回归](../../../tests/diagnostics/doctor-db.test.ts)在旧实现观察到 pending 被结算为 unknown、旧 schema 文件字节变化、已拥有库无法诊断、缺失/损坏库返回伪零；绿测独立核对业务/schema 字节、pending、owner lock 及缺路径未创建，并检验跨作用域的非零 effects 聚合。 [授权 HTTP 回归](../../../tests/integration/p24-doctor.test.ts)删除测试 Runtime 的真实 SQLite 表造成局部读失败；另用受控 getter 抛错模拟模型元数据不可读（红为 500，绿为 200 保留正常字段）。授权与脱敏既有断言仍通过。

**复现。** Node 22.23.4 / SQLite ABI 127：`npm exec -- vitest run tests/diagnostics tests/integration/p24-doctor.test.ts tests/unit/p24-round3-data.test.ts tests/unit/p24-round3-cli-security.test.ts --maxWorkers=1 --minWorkers=1`，6 文件、51/51；`npm run typecheck`、`npm run build -- --outDir <独立临时目录>/dist` 退出 0。另以隔离编译产物运行真实 CLI 子进程，验证缺库不创建→serve 创建→持锁时 file doctor→配对 attach doctor/shutdown→服务退出、owner lock 正常释放。未依赖共享 dist 的覆盖。SQLite 自身的 transient WAL/SHM 协调不等同于业务写入；不宣称持锁 live 数据库的文件系统零副作用。此准备轮未运行全仓。两轮均未启动浏览器、真实游戏、真实 Windows 输入或外部 provider，也未重新发布知识样本。

**整合保密门（工作树基于 `7d56434`）。** 在授权的 HTTP 200 正文实际读到三段无 token 格式的合成明文（观察异常、桥状态异常、真实 SQLite recovery payload）；生产 Commander 的无 `--db` JSON 也重复输出装配异常。新增正式入口负例首轮 2 失败、8 通过；修正三条路径后又在成功读取的 nested bridge status 中复现 helper 明文。用固定阶段码替换异常，并只查询故障类别和整数序号，不读取持久化 payload；桥状态保留结构化状态和合法计数，不复制 observer/helper 对象，控制和停机原因只保留允许的码，其余映射固定占位。既有 bearer / 配对 / 未认证回归不变。

第一份整合快照（最终桥字段投影之前）通过应用和 Web 类型/构建及 101 文件、919 通过、14 跳过；这不是最终源码成绩。其后授权 HTTP 负例实测未识别的 lifecycle 值与新增 capabilities/restarts/ipc 键进入输出。最终将桥能力枚举、桥状态、计数、布尔字段逐项投影，未知 lifecycle 固定为 `unknown`，合法计数及状态仍保留。

**最终整合验证。** `7d56434` 加最终工作树、Node 22.23.4、`UV_THREADPOOL_SIZE=1`：doctor 定向 3 文件 19/19；串行 `npm run typecheck`、`npm run build`、`npm run test:web`（Web 类型检查 + Vite 构建）、`npm run test:offline -- --maxWorkers=1 --minWorkers=1` 和 `git diff --check` 全部退出 0。全量离线结果为 101 文件、920 通过、14 条 Windows 平台条件跳过（934 总计），155.77 秒。此处不含另行执行的浏览器 E2E 或视觉验收。未提交。
