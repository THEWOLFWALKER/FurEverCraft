# B1→B2：托管代的本地只读 pin

这条线仅为可信宿主/独立本地 operator 和 worker 装配预留受限读取，**不注册模型、HTTP 或共享 CLI 能力**。通用项目派发仍为零；原生子进程是固定 B1 broker，不执行项目。没有 job stage、整树管理、用户授权发布闸或效果账本；不替代 G1/G2/G3 验收。

## 接口与边界

- [宿主桥接](../../src/adapters/workspace/pinned-volume.ts)接受既有 `VolumeHostBinding` 与真实 [B2 issuer](../../src/adapters/workspace/broker-protocol.ts)，由宿主在创建后绑定唯一 workspace ID。`open(lease, relativeFile)` 消费一次 issuer 对象；复制 JSON、伪造对象、其他卷、过期、撤销或不匹配当前 owner/epoch/generation 均拒绝。`open` 在 native ready 后再复查，`read()` 发出请求前及返回受控字节前均复查。显式 revoke 终止关联 broker；持有者也可 `close()` 并等待退出。发现 owner/epoch 变化仅在复查时拒绝，调用者须显式 `revoke` 才有即时取消。主机持有的前置 `current` 权威与单调时钟仍需可信注入。
- [原生 `pin-read`](../../native/harness/linux/managed-volume.c)是本地 operator 底层命令，不是业务授权 endpoint。它在**现有卷目录 inode 上持共享 flock**，锁内读取 `current` 并比对完整 generation，确认正式代 marker/目录 inode；相对读只在该代的 `openat2` 范围内，拒绝穿越、symlink、mount、硬链接和特殊文件，并复验文件及绑定。路径不进入公开返回；没有可写 FD、可挂载目录或宿主路径暴露。归属仍沿用 B1 可信本地同 UID/root 假设，不声称隔离恶意同 UID。
- pin 活跃时同卷 import/清理因独占锁冲突而拒绝（`workspace-volume-busy`），不会后台重试；兄弟卷写者独立，同卷共享 export 可以读同一代。读取完成、关闭、撤销、期限届满或 broker 异常退出都会终止 pin；锁由内核回收，不按 PID 猜测。后续写者能更新及回收退代。一个 pin 只读一个文件，最大 64 KiB；不做多文件历史快照或已读内容撤回。B2 宿主有上限计时器，原生等待读指令最多 30 秒；不保证任意恶意 broker 或故障内核 I/O 可被即时收回。
- broker stdout 仅用于固定 `pinned` 控制帧，FD 3 仅装二进制正文，stderr 仅为固定诊断；未完成或失败不返回其部分正文。pin 不返回 FD。固定 B2 canary 与任意项目执行都没有接到本协议。

## 离线验收

在支持 B1 的 Linux/ext runner 上，已有 `cc` 与 Node 22，运行：

```sh
./node_modules/.bin/vitest run --config vitest.config.ts --maxWorkers=1 --minWorkers=1 tests/integration/harness-volume-pin.test.ts tests/integration/harness-volume-boundary.test.ts tests/unit/harness-b2-protocol.test.ts
```

[验收](../../tests/integration/harness-volume-pin.test.ts)编译真实原生 broker，生成两个临时托管卷，用独立 B1 import 和 export 对照二进制字节，验证同卷排斥、跨卷拒绝、路径重绑定、lease 状态、原生 idle 超时及 SIGKILL 后恢复。基线 `e8b0cd7` 缺 pin 模块时测试收集失败（RED）；Node 22.23.4 / ABI 127 上，B1 原套件、pin、B2 protocol、固定 canary 共四套单 worker **23/23**，typecheck/build 通过。独立复审 `done-limited`：Node 22 定向 pin + protocol 9/9，另用独立编译的真实 broker 验证 65536 B 正常返回、只在读后复查时到期则零字节返回、在途撤销同样不返回字节，随后正常 import 与 pin 成功。未重跑全仓。也可由可信本地程序以 `pin-read <absolute-state> <workspace-id> <generation> <relative-file> <ms>` 启动原生边界，第四个 stdio 项必须配置二进制 pipe（FD 3），接收固定 ready 后发送单字节 `r`；不得将此命令当作 lease issuer，宿主应通过 TS 桥才具备 owner/deadline/revoke 检查。
