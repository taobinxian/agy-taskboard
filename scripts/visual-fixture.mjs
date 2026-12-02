// Isolated visual QA server. All execution uses MockAdapter; never opens the real database.
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Store, now } from "../packages/server/dist/db/client.js";
import { createApp } from "../packages/server/dist/app.js";
import { MockAdapter } from "../packages/server/dist/executors/mock.js";
delete process.env.AGY_TASKBOARD_FEISHU_WEBHOOK;
const dir = mkdtempSync(join(tmpdir(), "agy-visual-"));
const store = new Store(join(dir, "qa.db"), process.cwd());
store.setSettings({ dispatcher_enabled: false });
const agy = new MockAdapter([
  {
    output: "技术规划已完成：拆分前后端验收模块，明确边界与测试清单。",
  },
  {
    output: JSON.stringify({
      passed: false,
      summary: "实现可用，需要人工确认上线边界。",
      issues: ["请确认验收范围"],
    }),
  },
]);
const codex = new MockAdapter([{ output: "实现和验证已完成，等待交叉审查。" }]);
const app = createApp({
  store,
  dataDir: dir,
  adapters: { antigravity: agy, codex },
});
const project = store.list("projects")[0];
store.update("projects", project.id, { name: "个人产品工作室" });
const seeds = [
  [
    "梳理下一阶段产品方向",
    "backlog",
    "antigravity",
    "medium",
    ["产品规划", "待讨论"],
  ],
  ["实现 GitHub Issues 静默收集", "todo", "codex", "high", ["后端", "采集"]],
  [
    "设计任务详情与跨对话索引",
    "review",
    "antigravity",
    "high",
    ["设计", "体验"],
  ],
  ["优化执行体独立限流策略", "done", "codex", "medium", ["调度引擎"]],
  ["探索教学内容自动化流程", "backlog", "antigravity", "none", ["内容创作"]],
  ["补充工作流分支回归测试", "todo", "codex", "high", ["自动化测试"]],
  ["完善项目工作区初始化", "done", "codex", "low", ["工程化"]],
  ["打磨深色主题与键盘可访问性", "review", "codex", "medium", ["前端", "体验"]],
];
for (const [title, status, executor, priority, labels_json] of seeds)
  store.createTask({
    project_id: project.id,
    title,
    status,
    executor,
    priority,
    labels_json,
    description:
      "## 交付目标\n让任务、执行与审核形成一个清晰的闭环。\n\n- 记录关键决策与交付结果\n- 支持 Antigravity 与 Codex 按卡切换\n- 通过自动化测试验证验收标准",
  });
const reviewTask = store.list("tasks").find((t) => t.status === "review");
mkdirSync(join(dir, "runs"));
const log = join(dir, "runs", "qa.jsonl");
writeFileSync(
  log,
  JSON.stringify({ role: "user", text: "请检查任务详情的交互与验收标准。" }) +
    "\n" +
    JSON.stringify({
      role: "assistant",
      text: "已完成核对，关键状态流转和跨会话记录符合预期。",
    }) +
    "\n" +
    JSON.stringify({
      payload: { type: "function_call", name: "shell", arguments: "npm test" },
    }) +
    "\n",
);
store.create("task_runs", {
  task_id: reviewTask.id,
  run_number: 1,
  executor: reviewTask.executor,
  model: null,
  session_id: "qa-session-only",
  resume_from_session_id: null,
  status: "succeeded",
  trigger_reason: "manual_run",
  prompt_snapshot: "视觉验收临时任务",
  summary:
    "### 已完成\n实现 70/30 详情布局、Markdown 编辑与跨对话索引。\n\n- 支持工具调用详情\n- 保留会话与运行摘要\n- 等待人工验收",
  log_path: log,
  error_message: null,
  started_at: now(),
  finished_at: now(),
});
store.create("task_comments", {
  task_id: reviewTask.id,
  author_type: "user",
  author_name: "我",
  content: "请重点核对窄屏下的属性编辑和跨会话记录。",
  action: "comment",
  run_id: null,
  created_at: now(),
});
const workflow = store.list("workflows")[0];
const gate = store.createTask({
  project_id: project.id,
  title: "任务工作台 V2 · 交叉审查",
  description: "实现 → 审查 → 分支审批",
  executor: "codex",
  workflow_id: workflow.id,
});
app.dispatcher.run(gate.id);
await app.dispatcher.idle();
for (const [name, type, config_json] of [
  ["产品灵感 Webhook", "webhook", {}],
  [
    "开源需求收件箱",
    "github_issues",
    { repo: "owner/taskboard", interval_sec: 60 },
  ],
  [
    "本地 Markdown 收件箱",
    "local_markdown_dir",
    { directory: "/tmp/taskboard-visual-inbox", interval_sec: 60 },
  ],
])
  store.create("intake_sources", {
    project_id: project.id,
    name,
    type,
    enabled: false,
    cron_expr: null,
    target_status: "backlog",
    default_executor: "antigravity",
    config_json,
    last_run_at: null,
    created_at: now(),
    updated_at: now(),
  });
codex.steps.push({ delay: 600000, output: "QA execution completed" });
const live = store.createTask({
  project_id: project.id,
  title: "构建双执行体任务编排工作台",
  executor: "codex",
  priority: "high",
  labels_json: ["进行中", "前端"],
});
app.dispatcher.run(live.id);
await app.listen(Number(process.env.PORT ?? 19901));
console.log(
  `Visual QA: http://127.0.0.1:${app.server.address().port} (temporary DB, mock executors)`,
);
let closing = false;
for (const s of ["SIGINT", "SIGTERM"])
  process.on(s, async () => {
    if (closing) return;
    closing = true;
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
