# agy-taskboard

面向 Antigravity (`agy`) 与 Codex (`codex`) 的本地任务看板与分支工作流中枢。架构真源：[docs/DESIGN.md](docs/DESIGN.md)。

Phase 1 已实现：多项目与五列任务 API、SQLite WAL 持久化、按卡选择执行体、运行/评论/返工/跨对话记录、独立限流冷却、DAG 七种节点、静默采集、SSE、7 个 MCP stdio 工具及未激活的插件骨架。Phase 2 已接入 React 19 + Vite + Tailwind 工作台：五列看板、70/30 任务详情与跨对话、分支流程画布、静默采集与系统设置，支持浅/深色和 Sidecar 窄屏。

## 运行

要求 Node.js 26（使用内置 `node:sqlite`），不需要 C++ 数据库扩展。

```sh
npm ci
npm run build
npm test
npm run typecheck
npm run smoke
npm start
```

默认仅监听 `http://127.0.0.1:19900`，首页直接打开完整任务工作台。服务器静态托管 `packages/web/dist`，支持 SPA 深层路由回退。

| 环境变量                       | 默认值 / 用途                                                    |
| ------------------------------ | ---------------------------------------------------------------- |
| `PORT`                         | `19900`（`0` 可自动选择空闲端口）                                |
| `AGY_TASKBOARD_DB`             | `~/.agy-taskboard/taskboard.db`                                  |
| `AGY_TASKBOARD_URL`            | MCP 连接地址，默认 `http://127.0.0.1:19900`                      |
| `AGY_TASKBOARD_FEISHU_WEBHOOK` | 可选通知地址；也可通过 `/api/settings` 配置 `feishu_webhook_url` |

运行日志和 Git worktree 位于数据库同级 `runs/`、`worktrees/`。首次启动创建 `LOCAL` 项目，工作区为启动进程的当前目录，并创建 Codex 实现 → AGY 审查 → True 通知 / False 人工返工示例。Ctrl-C/SIGTERM 会停止采集、终止执行进程并关闭连接和数据库。

## 任务与工作流

通过 `POST /api/tasks` 传入 `project_id`、`title`、`executor: codex | antigravity`。默认进入 `backlog`，经人工筛选后 PATCH 为 `todo`，巡检器自动派发；`POST /api/tasks/:id/run` 可立即运行。不能直接伪造 `in_progress`，运行中改属性需先取消；返工评论会先停止当前运行，再回到 `todo`。

`request_rework` 评论支持 `resumeSession: true`，携带最近三轮交付摘要和所有评论续跑同执行体会话。`GET /api/tasks/:id` 返回 `runs`、`comments`、`relations` 和最近的 `workflowRun`；`GET /api/runs/:id/transcript` 返回结构化消息、工具调用、来源路径和续聊命令。

前后端字段统一使用设计中的 snake_case。`labels_json`、`graph_json`、`config_json`、`input_json`、`output_json` 在 HTTP 中传数组/对象，SQLite 中存 JSON 文本；`enabled`、`use_worktree` 在 HTTP 中传布尔值。

流程 `graph_json` 契约示例见 [docs/PHASE1.md](docs/PHASE1.md)。节点类型：`agent`、`review`、`condition`、`merge`、`shell`、`human_gate`、`notify`。条件边必须写 `branch: "true" | "false"`；其它边不写 branch。条件支持字段路径、字符串/布尔/数字/null、比较符、`&&`、`||`、`!` 与括号，不执行 JavaScript。未命中分支记为 skipped，合流等待所有上游结算。

人工卡点将流程暂停、任务置为 review，使用 `POST /api/workflow-runs/:id/resume` 或 approve 评论继续。服务重启保留人工卡点；中断的实际执行标为 failed 并将卡片留在 review，避免重复执行外部操作。

## 静默采集与 MCP

`POST /api/intakes` 支持 `webhook`、`github_issues`、`local_markdown_dir`。Webhook 条目要求 `source_ref`、`title`，可选 `description`；配置 token 后需要 `x-intake-token`。所有采集结果强制 backlog，以项目与 source_ref 去重。GitHub 过滤 PR 并翻页，本地目录读取直接子级 `.md` 普通文件，以绝对路径去重。采集失败与重复记录保存在 intake_logs 中。

定时源默认每 60 秒拉取，设置 `config_json.interval_sec` 修改。`cron_expr` 为保留字段，本轮显式拒绝非空表达式；`rss_or_json` 不在本轮已实现类型内。

```sh
node packages/mcp/dist/index.js
```

MCP 使用官方 SDK 的 stdio transport，标准输出只用于协议。工具清单与完整 REST 路由见 [DESIGN.md 第 5、6 节](docs/DESIGN.md)。

`plugin/` 包含 manifest、MCP 配置、规则、Sidecar 配置和启动脚本。`${PLUGIN_ROOT}` 是待宿主联调确认的路径替换值；Sidecar 清单已对齐原生字段，启动脚本可复用已有健康服务；本轮没有写入 `~/.gemini/config/` 或安装/激活插件。

## 验证边界

自动化测试通过 Mock 验证调度策略，并用真正的本地子进程测试 CLI JSONL 解析、会话 ID、日志、额度错误和强停。MCP 通过官方客户端完成协议握手与全部工具调用。适配器参数另以本机 CLI `--help` 核对；没有调用真实模型执行任务、发送飞书通知或连接私人 GitHub 仓库。插件/Sidecar 宿主激活仍由人工复核后进行。Phase 2 的浏览器截图与交互验收见 [PHASE2-ACCEPTANCE.md](docs/PHASE2-ACCEPTANCE.md)。

## 前端开发与隔离视觉验收

```sh
npm run dev -w @agy-taskboard/web
node scripts/visual-fixture.mjs
```

Vite 开发服务将 /api 代理至 127.0.0.1:19900。视觉验收服务默认监听 19901，使用临时数据库、Mock 双执行体与明确的 QA 数据，不接触真实任务库或调用真实模型，也不发送飞书通知；退出后自动清理。正式启动仍用 npm start。

看板的运行中卡片允许调整 position，状态与执行属性仍保持锁定；把其它卡片拖入进行中会调用真实运行接口。工作流支持连线插入步骤、显式连接、DAG 校验及自动保存，快速离开编辑器时也会提交有效修改。
