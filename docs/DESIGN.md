# agy-taskboard 架构与产品设计规范（V1 + V2 全量版）

> **目标**：打造面向 Antigravity + Codex 双执行体的「任务驱动协作中枢」，告别对话窗口管理，提供 **五列任务看板（议题看板）+ 可视化分支流程画布（流程看板）+ 双执行体自动巡检调度 + 跨对话索引 + 静默输入采集 + Antigravity Sidecar/MCP 插件 & 飞书通知**。

---

## 1. 系统总架构

```text
┌────────────────────────────────────────────────────────────────────────────┐
│                             三端统一交互入口                                │
│  1. 浏览器大屏 Web UI (http://127.0.0.1:19900)                              │
│  2. Antigravity Desktop 原生 Sidecar (Aux Pane Web UI)                     │
│  3. Antigravity MCP Server (对话/飞书群直接建卡、流转、评论、查进度)          │
└───────────────────────────────┬────────────────────────────────────────────┘
                                │ HTTP REST + SSE / MCP stdio
┌───────────────────────────────▼────────────────────────────────────────────┐
│                 agy-taskboard Server (Node v26 + TypeScript)               │
│  ├── SQLite Store (node:sqlite DatabaseSync, WAL 模式, 零原生编译依赖)      │
│  ├── Task & Comment Service (多项目、五列状态、父子/阻塞关系、跨对话索引)     │
│  ├── Dispatcher Loop (定时巡检 Todo、并发上限、限流退避、优雅取消/打回)       │
│  ├── Dual-Executor Adapters                                                │
│  │    ├── AntigravityAdapter (/opt/homebrew/bin/agy -p / -r, stream-json)  │
│  │    └── CodexAdapter (/opt/homebrew/bin/codex exec / resume --json)      │
│  ├── Workflow DAG Engine (V2: 顺序/条件分支/合流/审批/Webhook/飞书通知节点)  │
│  ├── Silent Intake Collectors (Webhook / GitHub Issues / 本地目录 / 定时)   │
│  └── Notifier (飞书自定义机器人 Webhook / 可选外部命令钩子，严禁硬编码密钥)   │
└────────────────────────────────────────────────────────────────────────────┘
```

### 技术栈选型（已核验本机环境）
- **运行时**：Node.js `v26.0.0` + TypeScript（ESM）
- **数据库**：内置 `node:sqlite`（`DatabaseSync`，开启 `PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;`），数据默认落盘 `~/.agy-taskboard/taskboard.db`（支持环境变量 `AGY_TASKBOARD_DB` 覆盖，测试用内存/临时库）
- **后端框架**：轻量原生 `http` 或 `hono` / `fastify`（优先零臃肿、`express` 或 `hono` + `@hono/node-server`），统一监听 `127.0.0.1:19900`（环境变量 `PORT` 可配）
- **前端栈（Phase 2）**：React 19 + Vite + TypeScript + Tailwind CSS v4 + `@dnd-kit`（或原生流畅拖拽）+ 轻量 SVG/HTML 分支画布（Zapier Paths 风格）
- **MCP Server**：`@modelcontextprotocol/sdk`（stdio 模式，复用本地 SQLite 或直调本地 HTTP API）
- **测试**：`node:test` 或 `vitest`

---

## 2. 核心目录结构

```text
agy-taskboard/
├── package.json                  # npm workspaces: server, web, mcp
├── tsconfig.base.json
├── README.md
├── docs/
│   └── DESIGN.md                 # 本文档（唯一架构与接口真源）
├── packages/
│   ├── shared/                   # 前后端/MCP 共享类型定义、常量、Zod Schema
│   ├── server/                   # 后端 API + SQLite + Dispatcher + Executors + Workflow + Intake
│   │   └── src/
│   │       ├── index.ts          # HTTP 服务 + 静态托管 web/dist + 启动 Dispatcher/Collectors
│   │       ├── db/               # schema.sql, client.ts, migrations
│   │       ├── executors/        # types.ts, antigravity.ts, codex.ts, mock.ts, transcript.ts
│   │       ├── engine/           # dispatcher.ts, workflow-runner.ts, condition-eval.ts
│   │       ├── intake/           # collector-manager.ts, github-issues.ts, local-watch.ts, webhook.ts
│   │       ├── notify/           # feishu.ts
│   │       └── routes/           # projects, tasks, runs, workflows, intakes, dispatcher, sse
│   ├── mcp/                      # Antigravity MCP Server (stdio)
│   │   └── src/index.ts
│   └── web/                      # Phase 2: React + Vite 前端（构建产物由 server 直接托管）
└── plugin/                       # Antigravity Plugin 打包目录（可软链至 ~/.gemini/config/plugins/agy-taskboard）
    ├── plugin.json
    ├── mcp_config.json
    ├── rules/AGENTS.md
    └── sidecars/
        └── taskboard/
            └── sidecar.json
```

---

## 3. 数据模型（SQLite Schema）

### 3.1 `projects`（项目 / 工作区）
| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | TEXT PK | UUID |
| `key` | TEXT UNIQUE | 项目短前缀（如 `AGY`, `DEEPAIX`, `LOCAL`），用于生成 `AGY-12` 编号 |
| `name` | TEXT | 项目名称 |
| `workspace_path` | TEXT | 本地工作目录绝对路径 |
| `default_executor` | TEXT | `'antigravity' \| 'codex'` |
| `default_model` | TEXT NULL | 默认模型（可选） |
| `seq_counter` | INTEGER | 自增任务编号计数器 |
| `created_at` / `updated_at` | TEXT | ISO-8601 |

### 3.2 `tasks`（任务卡 / 议题）
| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | TEXT PK | UUID |
| `project_id` | TEXT FK | 所属项目 |
| `code` | TEXT UNIQUE | 如 `AGY-1` |
| `title` | TEXT | 任务标题 |
| `description` | TEXT | Markdown 正文（支持追加返工/扩展记录） |
| `status` | TEXT | `'backlog' \| 'todo' \| 'in_progress' \| 'review' \| 'done'` |
| `priority` | TEXT | `'urgent' \| 'high' \| 'medium' \| 'low' \| 'none'` |
| `executor` | TEXT | `'antigravity' \| 'codex'`（**按卡片自由选择交给谁跑**） |
| `model` | TEXT NULL | 卡片级模型覆盖（如 `gemini-4-neon-high` / `gpt-5.4`） |
| `effort` | TEXT NULL | 推理档位（`low \| medium \| high \| xhigh`） |
| `labels_json` | TEXT | JSON 字符串数组 |
| `workflow_id` | TEXT NULL FK | 若绑定 V2 流程模板，则按流程 DAG 跑；否则走单卡直接执行 |
| `git_branch` | TEXT NULL | 绑定分支名或 Worktree 标记 |
| `use_worktree` | INTEGER | 0/1，是否在隔离 git worktree 中执行 |
| `parent_task_id` | TEXT NULL | 父议题 ID |
| `due_date` | TEXT NULL | `YYYY-MM-DD` |
| `position` | REAL | 列内排序权重 |
| `source_type` | TEXT | `'manual' \| 'mcp' \| 'webhook' \| 'github_issue' \| 'local_inbox' \| 'intake_cron'` |
| `source_ref` | TEXT NULL | 去重外键（如 GitHub Issue URL / 文件路径） |
| `created_at` / `updated_at` | TEXT | ISO-8601 |

### 3.3 `task_relations`（任务关系）
- `id`, `source_task_id`, `target_task_id`, `relation_type`（`'blocks' \| 'blocked_by' \| 'relates_to'`）, `created_at`

### 3.4 `task_runs`（执行轮次 & 跨对话索引）
| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | TEXT PK | UUID |
| `task_id` | TEXT FK | 关联任务卡 |
| `run_number` | INTEGER | 第几次执行（1, 2, 3...） |
| `executor` | TEXT | 本轮实际执行体 `'antigravity' \| 'codex'` |
| `model` | TEXT NULL | 实际使用模型 |
| `session_id` | TEXT NULL | **底层对话 UUID**（`agy` 的 `conversation_id` 或 `codex` 的 `thread_id`） |
| `resume_from_session_id` | TEXT NULL | 若本轮是续聊，记录续接的原会话 ID |
| `status` | TEXT | `'queued' \| 'running' \| 'succeeded' \| 'failed' \| 'cancelled' \| 'rate_limited'` |
| `trigger_reason` | TEXT | `'auto_poll' \| 'manual_run' \| 'review_rework' \| 'workflow_node'` |
| `prompt_snapshot` | TEXT | 本轮发给执行体的完整 Prompt |
| `summary` | TEXT NULL | 本轮交付摘要（展示在卡片详情页） |
| `log_path` | TEXT NULL | 本轮原始 JSONL 流日志文件路径（`~/.agy-taskboard/runs/<run_id>.jsonl`） |
| `error_message` | TEXT NULL | 失败或限流原因 |
| `started_at` / `finished_at` | TEXT NULL | 时间戳 |

### 3.5 `task_comments`（审核评论 / 返工记录）
- `id`, `task_id`, `author_type`（`'user' \| 'antigravity' \| 'codex' \| 'system'`）, `author_name`, `content`, `action`（`'comment' \| 'request_rework' \| 'approve'`）, `run_id` NULL, `created_at`

### 3.6 `workflows` & `workflow_runs`（V2 可视化分支流程）
- **`workflows`**：`id`, `project_id` NULL（全局或项目级）, `name`, `description`, `graph_json`（DAG 节点与分支边 JSON）, `created_at`, `updated_at`
- **支持的节点类型（`graph_json.nodes`）**：
  1. `agent`：指定 `executor`（`'antigravity' \| 'codex'`）、`model`、`promptTemplate`（支持 `{{task.title}}`、`{{task.description}}`、`{{prev.output}}`、`{{steps.<nodeId>.output}}`）、`sandbox`
  2. `review`：独立审查节点（可指定另一个执行体做交叉 Review，如 Codex 编码 → Antigravity 审查），输出结构化 `{ passed: boolean, summary: string, issues: string[] }`
  3. `condition`：条件分支节点（支持表达式/关键词/JSON 字段判断，如 `steps.review_1.passed == true`，产生 `true`（「成立」）与 `false`（「不成立」）两条支线，支持汇合节点 `merge`）
  4. `merge`：多分支合流节点
  5. `notify`：飞书 Webhook 通知节点（支持自定义卡片模板，发送给群或个人）
  6. `shell`：受控本地命令节点（如跑 `npm test`、导出文档，记录 exitCode 与 stdout 供下游 `condition` 判断）
  7. `human_gate`：人工审批卡点（暂停流程，将任务置为 `review`，等待人工点击「通过继续」或「打回重跑」）
- **`workflow_runs`** & **`workflow_node_runs`**：持久化每个节点的状态、输入输出 JSON、耗时与底层 `session_id`，支持在流程画布上实时高亮运行进度与点选查看任意节点的 I/O 上下文！

### 3.7 `intake_sources` & `intake_logs`（V2 静默采集器）
- **`intake_sources`**：`id`, `project_id`, `name`, `type`（`'webhook' \| 'github_issues' \| 'local_markdown_dir' \| 'rss_or_json'`）, `enabled` (0/1), `cron_expr` NULL, `target_status`（**默认强制 `'backlog'`，防恶意输入直接进 `todo`**）, `default_executor`, `config_json`, `last_run_at`, `created_at`, `updated_at`
- 任何采集源抓到的条目都按 `source_ref` 严格去重写入 `tasks(status='backlog')`，由人筛选后再手动拖入 `todo`。

### 3.8 `app_settings`（全局调度与通知配置）
- Key-Value 表：`dispatcher_enabled`（默认 `true`）、`poll_interval_sec`（默认 `20`）、`max_concurrency`（默认 `2`）、`rate_limit_backoff_sec`（默认 `300`）、`feishu_webhook_url`（可选，默认空）、`notify_on_review`（默认 `true`）、`notify_on_failure`（默认 `true`）。

---

## 4. 双执行体适配规范（已验证本机 CLI 参数）

### 4.1 `AntigravityAdapter`（`/opt/homebrew/bin/agy`）
- **首次运行**：
  ```bash
  agy -p "<prompt>" \
    --output-format stream-json \
    --mode auto \
    --dangerously-skip-permissions \
    [--model <model>] [--effort <effort>]
  ```
  `cwd` 设为项目 `workspace_path`（或 worktree 路径）。
- **续聊运行（如审核打回并勾选续接会话）**：
  ```bash
  agy -r <session_id> -p "<rework_prompt>" \
    --output-format stream-json \
    --mode auto \
    --dangerously-skip-permissions
  ```
- **会话 ID 提取**：解析 `stream-json` 输出中的 `conversation_id` / `session_id` 事件（若未在事件中返回，兜底通过目录变更匹配 `~/.gemini/antigravity-cli/brain/` 最新新建会话）。
- **查看对话（跨对话索引）**：后端提供 `GET /api/runs/:runId/transcript`，优先读 `~/.gemini/antigravity-cli/brain/<session_id>/.system_generated/logs/transcript.jsonl`，回退读 `~/.agy-taskboard/runs/<run_id>.jsonl`，返回结构化消息数组（role、timestamp、text、toolCalls）。

### 4.2 `CodexAdapter`（`/opt/homebrew/bin/codex`）
- **首次运行**：
  ```bash
  codex exec --json \
    -C <workspace_path> \
    -s workspace-write \
    --skip-git-repo-check \
    [-m <model>] [--worktree] \
    -o <last_message_tmp_file> \
    "<prompt>"
  ```
- **续聊运行**：
  ```bash
  codex exec resume --json \
    --skip-git-repo-check \
    [-m <model>] \
    -o <last_message_tmp_file> \
    <session_id> "<rework_prompt>"
  ```
- **会话 ID 提取**：从 `--json` JSONL 流中的 `thread.started`（`thread_id`）直接获取。
- **查看对话**：读取 `~/.codex/sessions/**/rollout-*<session_id>*.jsonl` 或回退读 `~/.agy-taskboard/runs/<run_id>.jsonl`。

### 4.3 限流与额度保护
- 捕获 stderr / JSONL 错误事件中的 `429`、`rate limit`、`quota`、`usage limit`、`capacity`、`RESOURCE_EXHAUSTED` 等模式：
  - 将当前 `task_run` 标记为 `rate_limited`；
  - 将任务自动回退至 `todo`（不丢失、不误标失败）；
  - 针对该执行体（`antigravity` 或 `codex` **独立冷却**！Antigravity 限流时 Codex 的卡片仍可正常跑！）进入指数退避冷却（5m → 10m → 20m，UI 顶栏明确显示冷却倒计时与手动重置按钮）。

---

## 5. REST & SSE API 契约

基础路径：`/api`

- **健康与调度器**
  - `GET /api/health`
  - `GET /api/dispatcher/status`（运行状态、当前并发、各执行体冷却倒计时、活跃运行列表）
  - `POST /api/dispatcher/pause` / `POST /api/dispatcher/resume` / `POST /api/dispatcher/tick` / `POST /api/dispatcher/clear-cooldown`
  - `GET /api/settings` / `PATCH /api/settings`
- **项目**
  - `GET /api/projects` / `POST /api/projects` / `PATCH /api/projects/:id` / `DELETE /api/projects/:id`
- **任务（看板核心）**
  - `GET /api/tasks?projectId=&status=&executor=&search=&label=`
  - `POST /api/tasks`
  - `GET /api/tasks/:id`（含 runs、comments、relations、workflowRun 摘要）
  - `PATCH /api/tasks/:id`（支持拖拽改 `status`/`position`、切换 `executor`/`model`/`workflow_id`）
  - `DELETE /api/tasks/:id`
  - `POST /api/tasks/:id/run`（手动立即触发运行，支持 `{ resumeSessionId?: string }`）
  - `POST /api/tasks/:id/cancel`（强停运行中的进程）
  - `POST /api/tasks/:id/comments`（支持 `{ content, action: 'comment' | 'request_rework' | 'approve', resumeSession?: boolean }`；`request_rework` 自动追加记录并将状态切回 `todo`，`approve` 切入 `done` 或恢复 `human_gate`）
  - `POST /api/tasks/:id/relations` / `DELETE /api/tasks/:id/relations/:relId`
- **运行记录与跨对话索引**
  - `GET /api/runs/:runId`
  - `GET /api/runs/:runId/transcript`（返回跨对话可读记录 + 一键续聊 CLI 命令）
- **V2 流程画布**
  - `GET /api/workflows` / `POST /api/workflows` / `GET /api/workflows/:id` / `PATCH /api/workflows/:id` / `DELETE /api/workflows/:id`
  - `GET /api/workflow-runs/:id`（含所有 `node_runs` 的 I/O 上下文与实时状态）
  - `POST /api/workflow-runs/:id/resume`（通过 `human_gate`）
- **V2 静默采集器**
  - `GET /api/intakes` / `POST /api/intakes` / `PATCH /api/intakes/:id` / `DELETE /api/intakes/:id`
  - `POST /api/intakes/:id/trigger`（手动立即拉取一次）
  - `POST /api/webhooks/intake/:sourceId`（外部 Webhook 推送入口，支持可选 `x-intake-token` 校验，强制写入 `backlog`）
- **实时事件流（SSE）**
  - `GET /api/events`：广播 `task.updated`、`run.started`、`run.chunk`、`run.finished`、`workflow.node.updated`、`dispatcher.status`、`intake.ingested`，前端零轮询秒级刷新。

---

## 6. MCP Server 工具清单（`packages/mcp`）

暴露以下工具供 Antigravity 对话及飞书协作群直接调用：
1. `taskboard_list_projects` — 列出所有项目与工作区
2. `taskboard_list_tasks` — 按项目/状态/执行体筛选任务
3. `taskboard_create_task` — 创建任务（默认进 `backlog` 或指定 `todo`，可指定 `executor: antigravity | codex`）
4. `taskboard_get_task` — 读取任务详情、最近运行摘要与评论
5. `taskboard_move_task` — 变更状态（如从 `backlog` 推进到 `todo`，或验收通过进 `done`）
6. `taskboard_comment_and_rework` — 发表评论，可选 `request_rework=true` 自动打回 `todo`
7. `taskboard_dispatcher_status` — 查询巡检器状态、当前运行任务与执行体冷却情况

---

## 7. 前端视觉与交互设计规范（Phase 2 验收准绳）

对标 Linear + 视频中 `dashi-taskboard` 的高密度清爽工作台风格：

- **主题与色彩体系（默认浅色优雅工作台 + 顶部一键切换深色模式）**：
  - 浅色底色：画布 `#F7F8FA`、卡片/侧栏 `#FFFFFF`、边框 `1px solid #E6E8EC`、主文字 `#111827`、次文字 `#6B7280`。
  - 深色模式：画布 `#0F1117`、卡片 `#161922`、边框 `#262B36`、高对比度文字 `#F3F4F6`。
  - 强调色：主交互紫蓝 `#5E6AD2`（Linear Indigo）；执行体徽标区分明确——**Antigravity** 用青蓝渐变徽标（`#0EA5E9`）、**Codex** 用翠绿/墨黑徽标（`#10B981`），一眼看清每张卡是谁在干活。
  - 五列状态圆点：`积压事项` 灰虚线空心圆、`待办事项` 灰实线圆、`进行中` 琥珀进度圆（带微呼吸动效）、`审核中` 翠绿圆、`已完成` 紫蓝勾选实心圆。
- **信息架构（左侧固定窄导航 228px + 顶部面包屑与视图切换栏 + 主工作区）**：
  - 左侧栏：项目切换列表、全局视图（`议题看板` / `流程看板` / `静默采集`）、底部巡检器状态胶囊（实时展示 Antigravity/Codex 状态与暂停开关）+ 设置入口。
  - 顶部栏：项目面包屑、`议题看板 | 流程看板 | 静默采集` Tab、搜索/按执行体筛选（全部 / Antigravity / Codex）、新建任务主按钮。
- **核心页面**：
  1. **五列议题看板**：卡片展示编号（`AGY-1`）、执行体徽章、1–2 行粗体标题、优先级信号格、绑定流程标识、标签胶囊、运行中脉冲指示；支持列间平滑拖拽与列头 `+` 快捷新建。
  2. **70/30 双栏卡片详情页（抽屉/全页）**：左栏呈现标题、Markdown 描述与迭代摘要、**执行轮次与「查看对话」跨会话面板**（支持展开完整对话气泡 + 一键复制 `agy -r` / `codex exec resume` 命令）、评论区与「打回待办 / 验收通过」双主按钮；右栏为下拉属性面板（状态、执行体切换、模型、优先级、绑定工作流、Worktree、关联任务）。
  3. **V2 流程看板（可视化分支画布）**：多流程 Tab + 自动保存状态 + 点选节点右侧配置抽屉（含 I/O `输入 -> 输出` 连接契约）+ **Zapier Paths 风格条件分叉与合流连线**（「成立」/「不成立」双支线 + 连线中段 `+` 插入节点）+ 节点运行实时高亮。
  4. **V2 静默采集页**：数据源列表（Webhook / GitHub Issues / 本地 Markdown 收件箱）、一键复制 Webhook URL、立即拉取按钮、最近入库记录。
  5. **完整状态覆盖**：加载态骨架屏、空态引导（附一键创建示例任务/示例流程）、错误态 Toast 与可操作重试按钮。
