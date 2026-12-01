# agy-taskboard

面向 **Antigravity (`agy`) + Codex (`codex`) 双执行体** 的本地任务看板与可视化分支工作流中枢。

## 核心能力
- **五列议题看板（V1）**：`积压事项 (Backlog)` → `待办事项 (Todo)` → `进行中 (In Progress)` → `审核中 (Review)` → `已完成 (Done)`
- **按卡选执行体**：每张任务卡可自由指定交给 **Antigravity** 或 **Codex** 执行，支持独立限流冷却与自动巡检
- **跨对话索引与审核打回**：每轮运行绑定底层 `conversation_id` / `thread_id`，卡片详情页可查看跨对话记录并评论打回迭代
- **可视化分支流程画布（V2）**：支持 `Agent` / `Review` / `Condition` / `Merge` / `Shell` / `Human Gate` / `Feishu Notify` 节点编排与实时运行观测
- **静默输入采集器（V2）**：支持 Webhook、GitHub Issues、本地 Markdown 收件箱定时静默采集进入 `Backlog`（强制人工审核后才进 `Todo`）
- **三端互通**：独立浏览器 Web UI + Antigravity Desktop 原生 Sidecar + MCP Server（对话与飞书群直接读写看板）

详细架构与接口契约见 [docs/DESIGN.md](./docs/DESIGN.md)。
