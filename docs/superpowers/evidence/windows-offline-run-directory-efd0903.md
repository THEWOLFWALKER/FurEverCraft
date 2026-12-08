# Windows 离线启动器：独立运行目录（基线 `efd0903`）

**done-limited（Linux 验证的源码增量）**。已交付的 RC3 仍为 `logs/<UUID>.log`；未改包、未重新打包交付、无需用户重测。

- RED：在含中文和空格的模拟解压目录中，两次启动真实 launcher、输入有效选择并等待退出，观察到旧版根目录只有 `launcher.mjs` 和 `logs`，而不是要求的 `runs` 联同 launcher；Vitest 由路径形态断言失败。Linux 上实际 launcher 的 Windows 预检仍正常返回 `PLATFORM_MISMATCH`，未模拟为 Windows 成功。
- GREEN：有效选择先独占创建 `runs/<UUID>/`（非递归 mkdir 不复用已存在目录），再以 `wx` 建立唯一 `report.log`，后续经同一描述符写固定阶段码。无选择、错误或多行输入不创建目录；同解压目录两次和另一解压目录独立。测试控制 UUID 复用，确认报错且已有两份报告原样保留；`runs` 被已有文件占用时同样不覆盖、不回退旧路径。路径在本机可信、非并发篡改的解压目录下使用，不宣称抵御同权限进程竞态。
- 未能创建目录/报告不启动子进程；运行中报告失败仍清理原有进程。子进程使用本次目录为 cwd，以绝对路径加载 CLI；SQLite 仍是 `:memory:`。额外 Linux 夹具调用只注入预检，真实 CLI 在中文/空格 cwd 完成 `PREFLIGHT_OK → START_OK → DOCTOR_OK → SMOKE_OK → STOP_OK`，cwd 无额外产物。现有故障回归仍验证 owned-child 清理与停止语义。

复现（Node 22.23.4，`UV_THREADPOOL_SIZE=1`）：`npm run build`、`npm run typecheck`、`npm exec --offline -- vitest run tests/packaging --maxWorkers=1 --minWorkers=1`（9/9）、`python3 -m unittest discover -s tests/packaging -p test_windows_package.py`（3/3；仅临时合成打包 fixture）、`git diff --check`。未运行新版 Windows CMD 或游戏，未上传资料。
