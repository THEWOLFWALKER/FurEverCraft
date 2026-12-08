# B1 · 本地托管卷

这是一套 `done-limited` 的 operator-only 卷底座，见[独立复审](../superpowers/evidence/harness-b1-managed-volume-review.md)。不注册文件工具、HTTP 路由或 `exec`，未连接共享 Harness CLI。G1/G2/G3 与 C 的发布闸/持久 effect witness 仍为 `not-done`。不把旧卷/新卷观察结果当作某个业务操作成功的证据。

## 本机验收入口

需要已有 Linux C17 编译器、Linux UAPI headers 和 Node 工具链；不下载、不自动编译 native、不提权。用自有、模式 `0700` 的临时目录和合成文件。此例 `B1_TEMP` 须是绝对路径、位于支持的同一挂载内，`WORKSPACE` 用 create 返回的 ID 替换：

```sh
B1_TEMP=$(mktemp -d /tmp/fec-b1.XXXXXXXX)
cc -std=c17 -O2 -Wall -Wextra -Werror native/harness/linux/managed-volume.c -o "$B1_TEMP/broker"
npm run build
mkdir -m 700 "$B1_TEMP/example"
printf 'hello\n' > "$B1_TEMP/example/main.txt"
node dist/adapters/workspace/volume.js create --state-dir "$B1_TEMP/state" --broker "$B1_TEMP/broker"
# 根据上一行 JSON 填入 WORKSPACE；不从模型或远程请求取值。
node dist/adapters/workspace/volume.js import --state-dir "$B1_TEMP/state" --broker "$B1_TEMP/broker" --workspace "$WORKSPACE" --from "$B1_TEMP/example"
node dist/adapters/workspace/volume.js inspect --state-dir "$B1_TEMP/state" --broker "$B1_TEMP/broker" --workspace "$WORKSPACE"
node dist/adapters/workspace/volume.js export --state-dir "$B1_TEMP/state" --broker "$B1_TEMP/broker" --workspace "$WORKSPACE" --to "$B1_TEMP/exported"
```

[TypeScript operator](../../src/adapters/workspace/volume.ts) 要由可信宿主固定 broker 可执行文件与 state 目录。`bind(id)` 只做形状验证与 ID 固定，**不做业务授权**；不可将 operator 对象、绑定工厂、外部路径或 broker 参数暴露给模型。公开身份只含冻结的 `workspaceId`、`generation`。`stageLocalImport()` 给操作员一个一次性的候选身份及 publish/abort 方法，不返回宿主路径、继承 FD 或可写 mount。内部 broker 也可用 `stage-export` 观察 no-replace 发布；两者的握手仅是本地 operator 流，不是 worker 控制协议；等待指令最多 30 秒，EOF 或非完整 `publish\n` 取消。

## B2 交接（`not-done`）

B2 只接收由可信宿主绑定的 `VolumeIdentity`（`workspaceId` + `generation`），不是模型传入的字符串、宿主路径或任意 FD/mount；broker 还必须验证该身份在 job lease 下仍为获准代。`inspect` 返回身份不授予持有该代的租约，暂存身份不授予发布或执行权限。[本地只读 pin 桥](b1-b2-pinned-read.md)可在 B1 的跨进程 inode 锁下复核已授权当前代并读一个有界文件；它不授予 writable stage 或任意 worker/exec。B2 仍须另证受限映射和整树取消/回收，不能让 worker 持有 B1 operator 权限或用宿主 shell 降级。

## 支持范围和模型

- [原生 broker](../../native/harness/linux/managed-volume.c) 首版只支持从 `/` 到各 endpoint **不越挂载**的本地 ext 系列 magic（验收为 ext4），需要 `openat2`、procfs FD 重开、目录 flock、ext 目录 flags、generation xattr、`renameat2(RENAME_NOREPLACE)` 和 `fsync`。不支持 casefold/encrypted 目录、符号链接祖先、跨设备/挂载、网络/虚拟文件系统（包括 overlay/tmpfs）、Windows。路径是无 `.`/`..`/空段的绝对路径；权限/FS 不能验证时拒绝，不能回退到前缀/cwd 或普通递归复制。
- 可信本地 operator 控制安装位置、state 和导出父目录，后两者必须为该 UID 独占的 `0700`。路径祖先只接受自身或 root 所有、不可被其他用户写（允许 root 的 sticky 中间目录，例如标准 `/tmp`）。导入树须自有且不可被 group/other 写；名字按 ext4 本地字节语义处理，不做跨平台规范化。可信 UID/管理员/内核若直接修改私有 state，不是可隔离的 adversary；任意用户态程序不得用 broker UID 暴露 state。例外测试手动注入替换，证明已观察到的竞争被拒，**并不证明对同 UID 篡改的完全隔离**。与 B2 集成前，不交出代的写能力。
- 句柄相对遍历；叶先用 `O_PATH` 固定并验证类型、单链接数、大小，再从受验证 procfs FD 重开同 inode，特殊对象不按数据打开。目录、路径与源/目标的复制清单在发布前复验 inode、权限、链接数、大小及 ctime/mtime；当前导入视图是复制结果，不是宿主多文件事务快照，不承诺能检测所有最后检查后的宿主源更新。目录移动不把新路径当成根；目标发布是已固定父 FD 上的 no-replace，不通过新名字重开。禁止 state 树与导入源重叠、在任意 state 卷下导出。只保留普通文件数据、层次及 owner executable bit，不复制 ACL、xattr、设备、所有权或归档语义。
- 每树最多 8 MiB 普通文件字节（稀疏按逻辑长度）、1024 个 file/dir 对象、16 层；输入路径单条小于 4096 B。不是宿主分区空间保留，也不是全用户/全卷总额。跨进程独占锁直接拿在卷目录 inode 上；export 持共享锁直到复制与发布结束。inspect 读取原子 pointer，不锁住写者，只返回观测时的已提交代 ID，不授予未来读取该代的租约。另一卷有独立锁。
- Create/import 先用私有 `t<id>` 建代，按 FD 写入、重新读取并同步归属标记；导入在复制、校验、同步完成后，以 no-replace rename 把同一 inode 提升为 `g<id>`，同步卷目录后才原子替换 `current`。旧 pointer 不因暂存或提升而改动。导出在 operator 父目录私有随机名暂存，最终 rename 拒绝覆盖。切换 `current` 或导出发布后，仍须 `fsync` 发布目录才回执；线性化后的同步失败或收据丢失不是“未发表”，无成功回执时可能是 `workspace-volume-publication-unknown`，不自动重放。尚未做真实断电或跨 DB 恢复证明。
- 进程死亡后内核释放 lease。下一写者在锁内做有界扫描（最多 4096 个目录项），只回收标记匹配且不是 current 的 `t<id>` 候选或 `g<id>` 代。不认领、不删除未知对象（包括旧版遗留无标记的 `g<id>`）；未知对象或扫描达到上限本身不阻断写者，但可能留下残余。原子 pointer 写用独立随机 `p<nonce>` 并 `O_EXCL`，不需重用或清理旧的 `pending`；切换前进程死亡可能留下 `p<nonce>`。未知对象、外部 export / create 暂存残余不会自动按名字清扫，由本地 operator 先确认无人使用再处理。C 负责 grant/goal rev 撤权、与发布线性化的闸和持久 witness，B2 负责 sandbox/进程树回收；这里的 abort 只取消本地未提交的复制候选。
