# Harness B1 · 独立复审

最终独立验收 `done-limited`。Node22 单 worker 独立定向 **6/6**：实际 native pre-marker create/import SIGKILL、staged/锁回收、pre/post-pointer SIGKILL、旧/新观测及新 writer 接管；未知 inode/ctime/字节保持。源码验证私有 t 先按 fd 标记并校验，后 no-replace 提升 g，再发布 `current`。作者 15/15、build/typecheck 见[实现证据](harness-b1-managed-volume-implementation.md)。既无最终全仓验证，也无设备/bind、断电、G1/G2/G3 或 `exec` 证明。以下是修复前实际进程死亡窗口，不涉及同 UID 竞争者写盘、设备/bind、断电或 G1/G2。基线 `84b3d4a`，使用当前候选 C 源，普通 UID 996、支持的 ext 语义挂载。只用自有临时目录/合成字节/限时子进程。作者 11/11 不覆盖这个更早窗口。

## 持有旧 current 不妨碍新写者被永久卡住

用同一 C 源编译两只 broker：正常 C17/严格警告版本、仅在测试二进制加 linker `--wrap=fsetxattr` 的版本。包装器在第一次 `fsetxattr` 进入点让自身收到 SIGKILL（不触及其他进程，无 syscall 副作用）；因此崩溃点固定在 [导入的 canonical `g<id>` 已创建、marker 还没写](../../../native/harness/linux/managed-volume.c#L402-L409)。正常 broker 先创建卷、实际导入 `baseline-payload`，再用测试 broker 尝试导入不同 `unpublished-payload`，退出 137。之后：

- 独立 `inspect` 返回原 generation；正常 `export` + `cmp` 证实仍为旧 payload。
- 新正常 broker 的 `import` 重试（退出 **1**）立即得到 `workspace-volume-source-changed`，不是卷忙。空旧代也同样复现。正常对照在另一份新 state 可导入。
- 未认领 inode 的 `inode:size:mode:ctime` 前后不变；这点正确，失败不是误删。真正阻塞是 [cleaner](../../../native/harness/linux/managed-volume.c#L322-L339) 把未标记的 canonical 候选判为致命异常，之后每次写同样遇到。[marker 检查](../../../native/harness/linux/managed-volume.c#L248-L257) 不应删除或认领未知对象。
- 对照测试 `create` 同一个 marker 死点：退出 137 时只遗留 state 下 `t<id>` 私有暂存；普通 create 可在同 state 返回有效新卷，旧暂存仍原样。符合文档中 create/export 崩溃暂存尽留本地操作员处理的限制。未见 create 与 import 同样阻锁，新修复应避免把 import 的未准备阶段放进 canonical 管理命名空间。

## 单包验收合同（交原实施 Sol）

在同一提交内使候选阶段名和受保护已标记代明确区分；按 fd/同一可信私有卷操作，先建立可验证 provenance/完成及 fsync 所需状态，再让候选进入代的回收/可发布命名空间。满足进度不依赖自动删未知 inode：允许隔离/保留未确认对象，但后续合法 writer 必须能进入、提交和导出；未知目录不得由命名形式推导归属。保留原 no-replace、inode lease、pre/post pointer 发布与未知结果语义。不改 B0/B2、真实业务发布闸/exec，也不做历史未知目录自动清扫。

用最小 test-only native 注入（例如现有 `--wrap` 思路）固化 `mkdir` 后/marker 持久化前死点，再以正常子进程断言：旧 current/旧 payload 不变、未认领哨兵持有的 inode 和字节不变、下一 writer 能在同一卷成功导入并导出正确新 payload。保留原 staged SIGKILL、独占锁与无覆盖回归；加 create 同点的非阻塞控制。至少复核同一窗口的 marker 未完成/完成但尚未切 current 与已切 current 的收据不确定区分；这是进程崩溃，不得写成设备、mount 或断电证明。下一次只复审这一个死点家族。
