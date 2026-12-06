# Windows 中文离线入口（基线 `5f28606`）

**done-limited**：当前源码/打包规则增加 `开始离线测试.cmd`，保留 `Start offline test.cmd` 和它的现有清单哈希字段。两入口用引号保护 `%~dp0` 路径、清理相同 Node 环境变量并启动同一个本地 Node 脚本；中文入口的脚本为 ASCII、打包后无 BOM 且 CRLF，传固定 `--lang=zh`，不调用 `chcp`、不插值输入。中文在 Node 提示和指导中显示，菜单仍用半角数字。

- `1`：环境自检、合成 IPv4 回环采集、实际库存/结果核对、自动关闭；`2`：环境自检、只读 `/doctor`、自动关闭；中文 `3`：仅平台/Node/SQLite 内存查询自检，不启动子进程。回车不启动也不建报告。报告保留原英文固定阶段码/指导与清理含义，不透传请求、子进程原始输出或凭据。重定向输入测试覆盖 EOF、非法数字、空白和多行；不把这些结果冒充 Windows 交互式粘贴验证。
- RED：真实 Python `stage()` 最初未包含中文入口；再补 CRLF 断言，发现 stage 保留 LF 不满足 Windows 打包约定。GREEN：临时 Git 提交真实启动器源码，使用生产 immutable export、stage 和 ZIP 写入规则；仅 vendor 档案使用替代 pins/合成 PE。ZIP 中文项设置 UTF-8 位，验证两入口存在、CMD 字节、包内清单与源码/启动器哈希。Linux Node 实际运行从带中文与空格目录 stage 后的启动器，确认菜单、空操作无日志、环境自检平台拒绝和固定报告。独立注入 preflight 成功探针验证 start/doctor/smoke/stop 调用计数均为 0；既有真实本机 CLI 回环验证 clean cleanup。
- Node v22.23.4：typecheck/build、定向 Vitest 32/32、Python packager 3/3、diff check。未启动 Windows/cmd.exe/Defender，未运行真实游戏、真实系统输入或模型网络；控制台字形、真实 Windows 便携 SQLite 加载和双击仍待验证。
- 只读盘点找到本机原始 Node ZIP 和 SQLite TAR，逐件 SHA-256 与现有两份 vendor pin 完全匹配。当前未发布或重写任何 ZIP；RC2 历史产物没有中文入口，未移动或修改。发布包应在此源码进入正式不可变提交后，由原 builder 使用匹配缓存和禁用 npm 网络，输出到新位置；若依赖未命中即停止。
