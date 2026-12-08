# Harness B0 · 独立复审

最终 `done-limited`：Node22 独立执行原缺陷的正式 CLI 用例（1 个用例内 3 个对照），可信普通路径接受，不可信父目录或原始 `jump/../input` 拒绝；`exec` 仍关闭。源码在规范化前拒绝 `..`，并将同一已验证规范化路径交给 `openSync`。作者冻结定向 58/58、build/typecheck，非全仓。以下为历史阻断。Node22 独立真实 CLI+probe 定向 8/8，实施方 57/57/build/typecheck 独立归属。B0 能力报告只读、不是 G1/G2、`exec.available/registered` 均 false；未验证 OS 沙箱。本次不归因/扩大到已知 S04 基线失败、MC 或 B1/B2。

## 修复冻结复验：单项真实路径解析阻断

Node 22 独立定向 10/10（loader/probe、真实 doctor、fixture），原 16 KiB + 1、非阻塞单 fd、FIFO/symlink 换项和脱敏/禁 `exec` 回归通过。新增独立真实 CLI 反例：在自己 HOME 下建随机目录，`safe/` 和 `other/child/` 为本 UID；`other/` 模式 0777；`safe/jump` 是到 `other/child` 的符号链接；`safe/input` 和 `other/input` 均为普通 0600 且含合法合成声明。 正常 `safe/input` 得 `config.loaded:true`，直接 `other/input` 得 `false`，但原始字符串 `safe/jump/../input` 得 **`true`**，越过了禁止链接/不可信祖先的合同。三次均为自有短时 `doctor` 子进程，没有项目或真实秘密。

根因：[trustedAncestors](../../../src/adapters/workspace/linux-capabilities.ts#L155-L169) 对 `resolve(file)` 检查，先词法擦掉 `jump/..`；[open](../../../src/adapters/workspace/linux-capabilities.ts#L189-L194) 用未经该检查的原始 pathname，Linux 先跟随 `jump` 后处理 `..`；末项 `O_NOFOLLOW` 不覆盖祖先。**只退回这一项**：拒绝原始 `..` 组件，或设计严格同义的校验路径与实际 open（若把规范化路径定义成 operator 实际选择，须清楚记录，不能再把原始路径交给 open，不得放宽 no-symlink/可信祖先）。固化上述正常、直连拒绝、symlink+`..` 拒绝三个现实 CLI 对照；不打印路径、声明或原始异常，`exec` 仍不可用。不重跑无关功能、不暂存。

## 原版真实 doctor 证人（历史；仅自有临时文件和超时子进程）

| 输入 | 实际结果 |
|---|---|
| 小型普通声明文件（正常对照） | `config.loaded:true`；未启用 exec |
| 8,388,923 B，完全合法同一声明，只增加 JSON 空白 | `config.loaded:true`（应固定拒绝超预算） |
| 预先存在的 FIFO（对照） | `config.loaded:false`，正常返回 |
| 同一临时路径：`lstat` 读到普通文件后，用测试 shim 一次交换为自有 FIFO；不启动写端 | 真实 `doctor` 到 2.5 s 超时，stdout 0 字节。只由本探针的 `spawnSync` 超时终止其自有 Node 子进程 |

根因：[loader](../../../src/adapters/workspace/linux-capabilities.ts#L146-L159) `lstat(path)` 和无界 `readFileSync(path)` 是两次路径解析；没有大小门、同 fd 验证、非阻塞/不跟随。仅检查末项的 lstat 也不保护祖先目录。没有打印任何配置数据或真实秘密。

## 单项修复交原 Flash

1. 明确常量上限（建议 ASCII/UTF-8 **16 KiB**，文档和测试采用同一值）；取得**一个**以 O_RDONLY + O_NOFOLLOW + O_NONBLOCK 或同等保护打开的句柄，在该 fd 上 `fstat` 验证普通文件、权限和长度，再以最多 limit+1 哨兵字节读取。文件增长时不能凭首个 stat 信任，也不得 `readFile(path/fd)` 读到 EOF 无界分配。所有失败/超额/不可用平台走固定无效码；finally 关 fd；无路径/内容/原始异常输出。FIFO/device 等须快速拒绝，不声称 node 对任意文件系统 I/O 保证 deadline。
2. 明确支持边界并**强制**：例如仅 Linux 可信操作员持有且不可由低信用户替换/写入的本地目录树；拒绝 symlink ancestors、可被非可信主体改名/写入的父目录，或用等价 pinned parent/directory handles。没有可靠的父路径约束就失败闭合；不能只 `realpath` 或先查后按不可信路径重开。明确同 UID/root 不在此文件授权威胁模型、远程/任意挂载不是已支持隔离证明。
3. 正式 CLI 定向回归验证小普通文件、恰好上限、超限、尾部增长、普通→FIFO/软链换项及祖先软链或不可信目录。用自有合成 fixture、超时可回收子进程、不读实际 host 秘密；断言固定 `config.loaded:false`、无泄漏及 `exec` 仍不可用。只改 loader/相应测试/契约；不动 B1/B2 产品、Harness A 或 MC。
