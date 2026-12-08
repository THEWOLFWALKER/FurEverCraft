# Windows x64 双击离线验收

这是 FurEverCraft 的**本地测试包**，不是 Minecraft 客户端，不调用真实输入、截图、游戏服务器或模型网络。仅用于项目授权的内部测试；项目根目录未发现许可证，不能据此将项目代码转授权或公开再发行。Node 许可证位于包内 `NODE-LICENSE.txt`，npm 依赖随包保留原始许可证及通知。

## 测试者

1. 向交付方获取 ZIP 的 SHA-256 并核对。断开互联网后，将 ZIP **全部解压**到一个较短且可写的本地目录（例如自己的 Downloads 下 `fec`），不要从压缩文件内部运行。Windows 需能正常执行便携式 x64 `node.exe`；组织策略禁止运行时，请联系管理员，不要绕过保护。
2. 双击 `开始离线测试.cmd` 打开中文菜单；也可双击 `Start offline test.cmd` 打开原英文菜单。如果你拿到的是旧 RC2，里面只有英文入口。本页介绍的中文入口须用包含它的源码提交重新打包，不能在旧包里找到。菜单只输入半角数字再回车，不必输入中文。
3. 在菜单选择：
   - `1` **本机合成 3D 采集测试（进程内）**：先用便携 Node v22.23.4 / ABI 127 与 SQLite 插件执行内存 `SELECT 1`；再在同一进程启动受支持的合成 3D 身体和本机 IPv4 回环控制接口，以固定脚本采石。`SMOKE_OK` 要求：后继身体帧是有效且严格递增的序号、库存从 0 增至 1、执行结果为 `confirmed/succeeded`，并有 `confirmed` 效果回执（`inventoryDelta: 1`、`inventoryEvidence: complete`）；同时要等关闭清理确认 `clean` 后才写出成功。预期顺序为 `PREFLIGHT_OK → START_OK → DOCTOR_OK → STOP_OK → SMOKE_OK`：先确认关闭清理，成功码最后出现。不会读取你的存档、游戏设置或真实游戏。
   - `2` **只读诊断（本机 CLI）**：只做预检和本机 CLI 的 `/doctor`，不派发采石，自动关闭本次子进程。预期 `PREFLIGHT_OK → START_OK → DOCTOR_OK → STOP_OK`。
   - `3` **仅环境自检**（中文入口）：只检查内置 Node、平台及 SQLite 内存查询，不启动服务。通过时只记录 `PREFLIGHT_OK`，没有 `START_OK` 或 `STOP_OK`。
   - **直接回车退出**：不启动服务，也不创建报告。不要重复双击正在运行的测试。
4. 报告路径相对于**本次解压目录**，不是终端当前目录。**已交付的 RC3 仍用 `logs/<UUID>.log`，无需重测；只有包含新版启动器的后续构建才用 `runs/<UUID>/report.log`**。新版每次有效菜单选择独占一个运行目录，目录只保留本次固定报告；空输入或无效输入不创建目录。若不能创建本次目录或报告，新版报 `REPORT_WRITE_FAILED`，不启动本次运行时或子进程，不改已有报告，也不回退到旧路径。运行中若报告写入失败，仍按正常流程清理本次运行时或子进程。失败时只抄本次窗口的固定阶段码，不用上次报告代替。报告仅含固定阶段码、时间、目标版本和固定指引，不含子进程流、HTTP 正文、账号、密钥、地址、SQLite 或 trace。测试不同版本请分别解压，不覆盖旧包。无需 npm、安装 Node、构建或浏览器。
5. `STOP_OK` 要求本次运行时/子进程的正常关闭与清理都已确认；模式 1 的 `SMOKE_OK` 只会在关闭清理返回 `clean` 后出现，清理不确定或抛错时不会先报成功。若启动地址未按时出现，或优雅关闭超时，启动器仅可终止本次创建的子进程；`STOP_FORCED` 表示请求终止后观察到退出，不是正常关闭；`STOP_UNCERTAIN` 表示未完成上述任一确认。断言失败不是重试依据；保留状态，不清库、不清锁、不按进程名称结束其他程序。该包只使用内存库，无法恢复此前独立的持久化运行。

## 构建与来源（仅交付方）

- 运行时：[Node 官方 v22.23.4 Windows x64 ZIP及 SHA-256](https://nodejs.org/dist/v22.23.4/SHASUMS256.txt)，ZIP SHA-256 `cbc74b5e0982c9dbb41525fd8fb5dcd32fbee237863f7829072f4639a1ce5f20`。
- SQLite：[WiseLibs 11.8.1 官方 win32-x64 ABI127 资源](https://github.com/WiseLibs/better-sqlite3/releases/download/v11.8.1/better-sqlite3-v11.8.1-node-v127-win32-x64.tar.gz)，SHA-256 `d279ce668f5714ce78798f8743b85474a057bf7d1d6284884244c2898572f6d9`。GitHub 旧资产没有发行者 digest；该锁定值由官方 release URL 与同一发行资产的 [GitHub API 下载端点](https://api.github.com/repos/WiseLibs/better-sqlite3/releases/assets/221343434) 以 `Accept: application/octet-stream` 下载比对，非独立签名证明。
- 在构建机将 Node v22.23.4 放到 PATH 中，用 Python 3.11+ 运行 `python3 packaging/windows-offline/package.py --commit <完整已提交的Git SHA> --node-zip /path/node.zip --sqlite-tar /path/sqlite.tgz --output /path/FurEverCraft-offline-win-x64-<新版本>.zip`（输出文件须不存在）。打包器只在新临时目录导出指定提交、锁定安装、从头构建；不接受共享 dist、不读工作树中的启动器或 README。包内 `BUILD-INFO.json` 记录完整源码 SHA、构建流程、锁文件、二进制、启动器、两个双击入口和每个 dist 文件的 SHA-256。目标机不执行构建命令。

模式 1 使用受支持的合成 3D 身体与注入脚本模型，不把 TCP slot-only 投影当成完整库存；slot-only 回环仍作为独立中继测试，必须显示 `partial`/未知，不能当作采集成功。Linux 上运行同一 launcher 的合成/CLI 与 SQLite 的测试，不等于实际 Windows 启动。Windows 断网双击、实际 SQLite 加载、Defender 或组织策略须按上面验收；没有 Windows 验收日志就不宣称这些步骤已实测。
