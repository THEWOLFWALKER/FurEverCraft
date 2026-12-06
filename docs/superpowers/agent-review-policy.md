# Agent Review Policy

- 产品/架构总审查优先使用 `uuapi/gpt-6.2-astra`。
- 代码缺陷、合同、测试与并发审查优先使用 `uuapi/gpt-6.2-sol`。
- 同一审查任务若代理失败，可复用已建立的代理上下文；不得无故重复开一批等价代理。
- 并行审查最多两个子代理；通常一个 Astra 总审查 + 一个 Sol 代码审查。
- 审查代理只读：不得改文件、提交、推送、启动 Minecraft/浏览器或执行真实输入。
- 先收齐审查结论，再由主代理或明确委派的开发代理修改；修改后必须重新验证和审查。
- 既有历史审查可以复用，但必须核对当前 HEAD、工作树和 `PROGRESS.md`，不能把旧快照当作当前结论。
- 报告必须区分 `done-offline`、`done-limited`、`blocked-external`、`not-done`，并指出正式入口、fixture/synthetic 自证风险和具体文件/测试证据。
