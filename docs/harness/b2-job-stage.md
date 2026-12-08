# B2：基于可信 B1 代的私有 job 暂存

基线 `bf6e9cb`；`done-limited`，仅离线私有数据桥。现有只读单文件 pin、canary 与 admission 均不提供此功能，也不是此包的验收替身。

- [固定 B1 broker](../../native/harness/linux/managed-volume.c) 的内部 `job-snapshot` 命令在真实卷 inode 的共享 `flock` 下，核对 lease 指定的当前代、正式 generation marker、源 inode 与树清单；复用 B1 的 descriptor-relative `openat2` 树复制、源/目标复验与目标 no-replace。只在可信 scratch 的本 job 私有目录中落地工作副本，不写 B1 指针，不调用 B1 import/publish。锁在复制完成后释放，旧代退休/后续导入不影响副本。
- [Host-only bridge](../../src/adapters/workspace/job-stage.ts) 接收预配置的可信 executable、卷 state 和独立本地 ext scratch（非 symlink、UID 所有、0700 且祖先可信）；绑定某 workspace 后才可消费一份真实 B2 host lease。校验 workspace、owner、epoch、generation、operation 和单调 deadline。既有 issuer `current()` 是业务授权源：若宿主随新导入使旧 lease stale，则旧 stage 拒绝继续；若仍授权此 job，结果只标实际复制的旧代，不声称 latest。所有 authority 检查（含清理后、返回结果前的最后一跳）遇到意外异常时只返回 `worker-stage-authority-unavailable`，不携带原异常、路径或 cause；既有 invalid/stale/expired 不改变。
- 真实工作副本只可从本进程的受限 `list/read/write/mkdir/remove` 操作（`remove` 只处理文件或空目录），校验相对路径、UTF-8、16 段、每段 255 bytes、合计 <4096 bytes；不返回宿主路径、可用目录 FD、执行入口或发布方法。源与工作副本共享上限为 1024 个树条目、8 MiB 内容；单 bridge 最多 8 个活跃 job，每 job 最多一个排队的写入载荷。同步 FS 操作有限量、不可抢占；在接收每次操作及返回前复查 lease，不承诺故障内核 I/O 的硬实时停止。正常 finish/close、到期、撤销或运行 I/O 错误清理私有 job；输入参数/配额拒绝不消费 stage。清理失败拒绝结果并保留该进程的配额占位，不递归删除重绑定目录。
- `finish()` 单次封口，按相对路径排序输出 `pending-verification`、不可变 `base`（workspace + generation）和 `operationId`，逐项为新增/改动/删除与前后条目描述（文件 size、SHA-256、可执行位；目录类型）。它不是可应用补丁、持久效果凭证或 publish 资格；只返回元数据，副本已清理。后续独立完成差异复核、内容交接和 C 发布闸。

## 范围和复现

这是**可信单进程控制的数据操作**，不是与任意同 UID 写者并存的 sandbox：初始复制后没有 worker mount、外部 editor、文件监视器加载器或用户进程获准接触 scratch。用它作为真正 worker 的前置，不把 scratch 私有性当作隔离证据。没有宿主改动、下载、提权、共享 CLI/模型能力；无 cgroup 委派时通用项目 spawn 仍是 **0**（job-snapshot 只启动固定可信 broker）。进程崩溃后遗留 scratch 不会自动删除；限制为进程内，不是跨进程 aggregate 内核配额。通用 worker、独立 G1/G2/G3 和发布保持 `not-done`。

已有 Node 22 和 C17 编译器，在 B1 支持的 ext runner，使用不含用户数据的临时卷运行：

```sh
./node_modules/.bin/vitest run --maxWorkers=1 --minWorkers=1 tests/integration/harness-job-stage.test.ts tests/integration/harness-volume-pin.test.ts tests/integration/harness-volume-boundary.test.ts tests/unit/harness-b2-protocol.test.ts
npm run typecheck
npm run build
```

[真实双进程验收](../../tests/integration/harness-job-stage.test.ts)从独立 B1 import 的嵌套树创建 job，验证二进制读取、增删改、只读清单和差异；修改后独立 B1 export 的旧字节仍一致，另一份导入的新代也不被差异回写。覆盖伪造/跨卷/原生代过期/replay、路径穿越和静态 symlink 重绑定、准备阶段及在途撤销、epoch/到期/错误/超配额、结束后拒绝迟到操作。仅离线临时项目，不运行其中任意文件。

## 独立复审

隔离 `bf6e9cb` 树仅叠冻结四路径，Node 22.23.4 的 typecheck、build 与上述四套单 worker **35/35**；测试前后逐项摘要一致。首版独立反例在 `finish` 清理后的 authority lookup 把真实 `ENOENT` 宿主路径透出；修补后准备前、复制后、操作中及清理后等七个注入位置仅返回 `worker-stage-authority-unavailable`、不携带原错误，后续独占导入正常。另在隔离树验证：精确填至 8 MiB 后拒绝多一字节，同时挂起的第二次写入返回 busy，主动关闭使在途 `finish` 无 diff，替换 job 根 inode 后拒绝清理并保留替换目录的 sentinel。额外两项验证仅在临时夹具执行，不重复计入冻结套件。真实 1024 项验收到达边界，期间全程不提权、不启动项目、不发布。
