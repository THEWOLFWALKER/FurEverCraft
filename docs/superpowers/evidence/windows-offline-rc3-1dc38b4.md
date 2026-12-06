# Windows x64 RC3 内部包 — `1dc38b4`

**done-limited** · 在 Linux 用 Node 22.23.4 与提交 `1dc38b48b549d96798fb4c972e90d2593e37affc` 中的正式 immutable builder，通过 `git archive` 新目录导出。构建和第二次独立编译都在 `unshare -Urn` 网络命名空间（无默认路由）内，固定 `/home/orca/.npm` 缓存、`npm_config_offline=true`、`--ignore-scripts`；未下载。RC2 未改动，也没有从旧 ZIP 重组。

- [内部 RC3 ZIP](/home/orca/FurEverCraft-delivery/windows-offline-RC3-1dc38b4/FurEverCraft-offline-win-x64-RC3.zip)：**71,161,001 bytes**，SHA-256 **`5558d7e5f0122afc5254d44811df73438d39e7ea5d8d5e5e91d5e2737f7e4327`**。产物在源码树外；[交付说明](/home/orca/FurEverCraft-delivery/windows-offline-RC3-1dc38b4/交付说明.md)。
- 独立读取 ZIP 确认 **8,210** 条目 CRC 正常、无 Windows 大小写折叠重复、无绝对/回退路径。根列表和子目录限定为 launcher、编译产物和锁定依赖；没有数据库、旁车、日志、用户配置、游戏 JAR、Web dist 或额外原生二进制。182 个生产包版本全部与提交锁文件一致。
- 两个缓存原始 vendor 档案按全 SHA 验证：Node ZIP `cbc74b5e0982c9dbb41525fd8fb5dcd32fbee237863f7829072f4639a1ce5f20`，SQLite TAR `d279ce668f5714ce78798f8743b85474a057bf7d1d6284884244c2898572f6d9`。包中 Windows x64 PE 二进制逐字节等于原档案文件，Node 原许可证字节一致，SQLite 依赖许可证随附。
- `BUILD-INFO` 源 SHA、锁、launcher、双入口、原生二进制及所有 **315** 份 dist 的哈希从 ZIP 重新计算并核对。再次从同一提交 fresh export、离线 `npm ci` 和编译，全部 315 个发布文件与包内逐字节一致，包括 CLI（SHA-256 `f807e949a90a473bdbf6a7d35076b48322dd92885a22c8397578824949913ca2`，含 `checkpoint-message`、`resume-message`）。
- 英文 CMD `fd309c97f3e5e011bcb19be5cfa7472503d06c973df8e1a0d5297a65568b228a`；中文 CMD `f088801c823b75a15a8941796969f4fba2166a878bbc9df08a02681b4ff795e0`，ZIP 中文文件名 UTF-8 位已置，解压字节为无 BOM 的 ASCII/CRLF，固定 `--lang=zh`。从实际 ZIP 取出 launcher，在 Linux Node 从中文和空格目录运行，显示中文菜单，空回车不生成日志。

没有运行 Windows/cmd.exe/Defender 或 Windows 版 SQLite；Linux ZIP、源码和 Node 菜单验证不能替代 Windows 断网双击。未运行真实游戏、系统输入、截屏或外部模型。
