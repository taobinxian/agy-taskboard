# Phase 2 交付与验收记录

日期：2026-12-02。基于 Phase 1 的 9949dfd，在 main 按本轮明确要求开发。

## 交付范围

- React 19 + Vite + TypeScript + Tailwind CSS v4 workspace，根 build/typecheck 覆盖 shared、server、mcp、web。
- 浅/深色工作台、228px 导航、项目创建与切换、SSE 断线重连后刷新、搜索与执行体筛选、巡检/冷却控制及设置。
- 五列看板，跨列与列内拖拽、按卡选择执行体和完整新建表单。进入进行中调用运行接口；运行中的卡片仅放开 position 元数据更新。
- 70/30 详情、Markdown 编辑、运行摘要与耗时、原生转录与工具调用、续聊命令复制、审批/返工/强停、属性与任务关联编辑。
- 七种 DAG 节点、双条件支线、合流、连线插入、显式连接、节点配置、DAG 校验、串行自动保存、快速离开时提交有效修改、实际运行状态与输入输出预览。
- Webhook / GitHub / 本地 Markdown 采集源管理，启停、手动触发、日志、去重与强制 backlog 提示。
- 原生 Sidecar command/args/display_name/has_web_ui/restart_policy/ui_config 清单；启动脚本核验服务身份后安全复用，包装进程退出不关闭已有服务。
- 正式后端托管构建资源与 SPA fallback；缺失静态资源返回 404。

## 最终自动化结果

| 命令 | 结果 |
|---|---|
| npm run build | 四个 workspace 构建通过，Vite 生产包生成成功 |
| npm run typecheck | 全部 TypeScript 检查通过 |
| npm test | 28 tests / 28 pass / 0 fail / 0 skipped；原 22 项完整保留 |
| npm run format:check | All matched files use Prettier code style |
| git diff --check | 无空白错误 |
| npm run smoke | health/projects/events、React 首页、JS 资源与 SPA 深层路由通过；SIGTERM exit 0 |

新增自动化覆盖：真实首页及 JS/CSS、SPA 深层路由、缺失资源 404、原生 Sidecar 清单、条件边插入与 DAG 合法性、全零初始位置重排、运行中只允许排序、Sidecar 真实进程复用及退出不影响已有服务。

```text
GET /api/health → 200 ok=true
GET /api/projects → 200 LOCAL seeded
GET /api/events → 200 SSE connected
GET / + JS asset + SPA deep route → 200 React app
SIGTERM → exit 0; server stopped cleanly
```

## 浏览器实测

使用 agent-browser 独立会话，连接 scripts/visual-fixture.mjs 启动的真实服务；数据和运行全部来自隔离的临时 SQLite 与 Mock 执行体，产品页面不内置演示数据。

- 桌面 1440×900：五列、浅/深色、详情、跨会话、分支连线与审批高亮、静默采集均截图复核。详情实际列宽 782.594px / 335.406px，约 70/30。
- 窄屏 480×800：导航折叠、看板内部横向滚动、详情纵向布局、静默采集与居中的流程画布均正常。页面 scrollWidth=480，无根页面横向外溢。
- 新建议题选择 Codex，经真实 HTTP 创建后落库 executor=codex、status=backlog，标签正确。
- 修改详情执行体已持久化；转录面板实际呈现 user/assistant/tool 与工具调用详情。
- 拖动初始 position 都为 0 的卡片到列首，实际落库顺序为 LOCAL-11(0)、LOCAL-1(1024)、LOCAL-5(2048)。
- 修改流程名称后，后端值与“已自动保存”状态一致。快速编辑后立即切换视图的回归也已确认落库。
- 浏览器 errors 输出为空。

截图目录：`/private/tmp/agy-taskboard-phase2-screenshots/`。

| 文件 | 内容 |
|---|---|
| 01-board-light.png | 桌面浅色看板 |
| 02-task-detail.png | 70/30 详情与跨会话 |
| 03-workflow-light.png | 工作流桌面视图 |
| 04-workflow-branches.png | True/False 分支与审批高亮 |
| 05-intake-light.png | 桌面静默采集 |
| 06-intake-narrow.png | 窄屏静默采集 |
| 07-board-narrow-dark.png | 窄屏深色看板 |
| 08-board-dark.png | 桌面深色看板 |
| 09-detail-narrow-dark.png | 窄屏深色详情 |
| 10-workflow-narrow-dark.png | 最终窄屏画布居中 |

## 进程与激活边界

正式入口 smoke 已正常退出；视觉验收服务收到 SIGTERM 后 exit 0，临时数据库自动删除；独立浏览器会话已关闭。

未激活或修改 ~/.gemini/config 中的插件/Sidecar；待派发方最终视觉复核后挂载。没有调用真实 AI 模型、抓取真实外部采集源或发送飞书通知。仓库没有远端配置，故只能提交本地 main，无法 push/MR。
