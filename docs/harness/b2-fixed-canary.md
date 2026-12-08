# B2 验收片段：固定可信 canary 与零项目派发

固定可信 canary、进程内 host lease/帧验证与零项目派发分支为 `done-limited`。独立 Node 22 在普通 UID 复跑本文两份测试 **4/4**（真实固定 canary 1、host 协议与 admission 3）；作者另报告定向 17/17，非全仓。任意项目 worker、完整 G1/G2、持久恢复和模型 `exec` 仍 `not-done`。固定程序的通过不是任意命令能力。

## 实跑

Linux x86-64，已有静态 C 编译器、Linux UAPI headers 和 util-linux `unshare`。不要更改 cgroup、内核、系统挂载或权限；测试只在独立 mount namespace 内创建私有 tmpfs，不需要在宿主提权或安装。用普通用户、Node 22 执行：

```sh
./node_modules/.bin/vitest run --config vitest.config.ts --maxWorkers=1 --minWorkers=1 tests/unit/harness-b2-protocol.test.ts tests/integration/harness-linux-boundary.test.ts
```

[原生固定 canary](../../native/harness/linux/isolation-canary.c)由测试从本仓库源代码静态构建，不接受来自项目的 executable、argv 或镜像。它只把自身复制到新 tmpfs，根只读且不挂 host `/usr`、`/proc`、`/dev`；数据经有上限的 stdin 复制到分离的 32 KiB/24 inode、nosuid/nodev/noexec 私有 tmpfs。固定程序重新 exec 前清空环境、关闭额外 FD、降 capability、设置 `no_new_privs` 与 seccomp，运行时再验证约束。启动器由测试用 `unshare` 创建 user/mount/PID/network/IPC/UTS namespace；这不是生产 loader。没有分发第三方工具链/镜像；CI 使用本地编译器/静态 runtime，不承诺 binary 可分发或可签名复现。

[集成测试](../../tests/integration/harness-linux-boundary.test.ts)用纯合成宿主、兄弟卷模拟目录、控制面模拟文件、env 和显式继承 FD 正例输入。固定程序内部验证能读 stage、写 stage、观察 tmpfs 字节和 inode 满额，不能读宿主三个路径、打开网络和 Unix socket、clone 或改写 tool；外部验证结果帧、字节未变和过量 stdin 拒绝。输出只为固定验收标签，测试有超时；**没有证明任意项目的 stdout 上限、daemon/整树退出、取消或卷效果**。没有运行宿主真实网络探针、文件凭据探针或用户项目。

[主机 lease 协议](../../src/adapters/workspace/broker-protocol.ts)由可信 issuer 铸造不可序列化后重放的对象身份；首次 claim 消耗对象、复查 owner/workspace/generation/grant epoch/deadline。已 claim 控制帧只接受可信 supervisor 通道，绑定 operation、scope、deadline 和递增序号（目前仅 ready → stopped），拒绝超长/错序/多字段或失效帧。模块不提供可被项目访问的 supervisor 通道；canary 的 stdout 不进入该解析器。`stopped` 不是清理凭证，协议也不提供 ledger/persistent replay。业务 owner/epoch 权威仍由可信 composition 注入；另见[本地只读 pin](b1-b2-pinned-read.md)，它可以在 B1 inode 锁下复核当前代，但尚未接到 canary 或任意项目执行。

[Admission](../../src/adapters/workspace/linux-worker.ts)没有项目 spawn 路径：无可信委派配置时返回 `isolation-backend-unavailable` / `delegated-cgroup-not-configured`；有配置也仍返回 `qualified-worker-not-wired`。在当前 Linux runner，UID 996 可创建组合 namespaced 进程，cgroup v2 在 `/sys/fs/cgroup`，根为 root:root `0555`；未提供可用的委派 job subtree，未尝试改变它。这是本 runner 缺件，并非所有 Linux 都不能运行 worker。

## 后续合格 runner 必须证明（目前 `not-done`）

- 确认已委派 cgroup v2 subtree 和可用 `pids.max`, `memory.max`（及 swap 策略）、`cpu.max`、`cgroup.kill`、`cgroup.events`。没有成功设置/确认或第一次项目执行不能原子进入受限组时，保持项目 spawn=0。
- 可信 host/native owner 持 B1 inode 互斥锁，从租约绑定的当前 verified generation 复制到每 job 私有、有 inode/byte 限额的 stage；真实 B1 两卷与独立 reader 证明宿主、兄弟卷与控制 socket 不可见。不得授予 model FD、root、工具链或 mount 权限。
- 校验真实镜像来源、不可变只读和许可；按实际 syscall policy 证明无网络（loopback、DNS、外部）、看不到 env/FD/宿主 proc、无法改变镜像、不继承管理通讯。独立探针需用同一个已受限的项目派发路径并做正例/负例，不得引用固定 canary 替代。
- 独立于项目 stdout 观测最坏输出、磁盘、内存、PID、CPU 和 deadline；取消/撤权/owner 退出杀整 cgroup，核对 `populated 0` 与全部独立记录的进程。cleanup 未证明则冻结而非复用，重启时仍要有证据。发布闸和持久效果凭证在 C，通过前不提交 stage 或宣称效果。
