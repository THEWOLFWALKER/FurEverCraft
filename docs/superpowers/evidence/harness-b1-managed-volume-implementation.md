# Harness B1 · 作者冻结证据（84b3d4a）

独立接受 `not-done`，交 lead 指定另一 Sol。仅 [TS operator](../../../src/adapters/workspace/volume.ts)、[Linux native](../../../native/harness/linux/managed-volume.c)、[B1 integration](../../../tests/integration/harness-volume-boundary.test.ts) 和[独立入口/合同](../../harness/b1-managed-volume.md) 属此包。未修改 B0、共享 CLI、PROGRESS；未暂存、提交、联网或提权。

- RED：独立进程验收先因缺 broker 失败；随后分别复现了未复验暂存导致晚写入仍发布、误按被替换的暂存名递归清理而删除合成宿主 canary；在 staged-export 接入前，late-target 回归无 staged frame。相应回归均转绿。
- GREEN：Linux 6.1.0-35-amd64，ext4 根挂载，普通 UID 996，Node 22.23.4 / ABI 127。`npm run typecheck`、`npm run build`；单 worker `vitest run --config vitest.config.ts --maxWorkers=1 --minWorkers=1 tests/integration/harness-volume-boundary.test.ts tests/unit/harness-isolation-fixtures.test.ts` **11/11**（9 B1 + 2 已有 fixture）。构建后独立 Node 入口 create/import/inspect/export，另进程与 `cmp` 核对；同目标重导出稳定拒绝且 canary 不变。
- 直接见证：两个卷和宿主使用不同 canary；越额、链接/硬链/FIFO/socket、`/dev/shm` 挂载穿越、非法 ID、现有和晚创建目标拒绝，源 rename 或 staged rename/late writes 不发布；lease 独占时另写拒绝，abort/SIGKILL 后旧代完整、新进程接管。真实设备节点夹具未运行：无 `CAP_MKNOD`，自有临时目录创建尝试返回 `Operation not permitted`；FIFO/socket 证明特殊类拒绝，不能代称真实设备测试。未创建 bind mount 或运行断电注入；未重跑全仓、不归因其他 package。
## 独审单项：import marker 死点与接管

- RED：独立 `--wrap=fsetxattr` 测试二进制在 marker 写入前自杀，普通 reader 仍读旧代；之后普通 writer 退出 1，`workspace-volume-source-changed`。同 marker 死点 create 对照正常接管。wrapper 只在[测试编译](../../../tests/harness/native/volume-crash.c)中链接。
- 修复：create/import 在 `t<id>` 里建立并按 FD 复验 marker；准备完成后同步并以 `RENAME_NOREPLACE` 提升为 `g<id>`，同步卷目录后才切 `current`。扫描有界，无 marker / 无法证明归属的 inode 原样留下、不阻塞后继写者；短命 pointer 文件随机命名以避开未知 `pending`，不把它当清理目标。
- GREEN：原生进程 SIGKILL 覆盖 marker 未写、标记已写且 staged 未提升、已提升但未切 pointer、已切 pointer 尚未回执。独立 export 分别观察到预期旧/新字节，TS 对后两种测试均报 `workspace-volume-publication-unknown` 而非成功；无需删除未知对象，随后新写者可发布。同名未知对象、旧 `pending` 的 inode/ctime 与合成字节不变。Node 22.23.4 / ABI 127 上相同单 worker 定向 **15/15**（13 B1 + 2 fixture），typecheck、build 和 whitespace 检查通过。未重跑全仓；真实进程崩溃不是掉电试验。独审接受仍为 `not-done`。

## 范围

- 范围裁决：首版无沙箱用户、可写代 mount/FD、任意本机执行、共享 CLI 或 C ledger。根挂载上的本地 ext 文件系统之外关闭；父路径可观测重绑定和源/暂存变化检测不等于隔离恶意同 UID/特权修改，不能把当前 broker 当作 exec sandbox。文件数/大小是单树预算，C 的发布闸与 effect witness、完整 G1/G2/G3 均不得据此勾选。
