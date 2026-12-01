# Phase 1 接口补充与验收

本文补充 DESIGN.md 未给定的 JSON 形状与实际运行约束，不改动 Phase 2 的视觉规范。

## DAG 示例

```json
{
  "name": "Implement and review",
  "graph_json": {
    "nodes": [
      {
        "id": "implement",
        "type": "agent",
        "executor": "codex",
        "promptTemplate": "{{task.title}}\n{{task.description}}"
      },
      {
        "id": "review",
        "type": "review",
        "executor": "antigravity",
        "promptTemplate": "Review: {{prev.output}}"
      },
      {
        "id": "branch",
        "type": "condition",
        "expression": "steps.review.passed == true"
      },
      {
        "id": "accepted",
        "type": "notify",
        "message": "Ready: {{task.title}}"
      },
      { "id": "rework", "type": "human_gate" },
      { "id": "join", "type": "merge" }
    ],
    "edges": [
      { "source": "implement", "target": "review" },
      { "source": "review", "target": "branch" },
      { "source": "branch", "target": "accepted", "branch": "true" },
      { "source": "branch", "target": "rework", "branch": "false" },
      { "source": "accepted", "target": "join" },
      { "source": "rework", "target": "join" }
    ]
  }
}
```

模板变量支持 `task.*`、`prev.output` 和 `steps.<nodeId>.output`；结构化输出还可以直接按 `steps.<nodeId>.passed`、`steps.<nodeId>.exitCode` 引用。Review 必须输出 `{ "passed": true, "summary": "...", "issues": [] }`，不合法的 JSON 或字段类型会明确标记节点和流程失败。

Shell 节点使用 `{ "type":"shell", "id":"tests", "command":"npm", "args":["test"], "timeout_ms":60000 }`。通过 spawn 执行独立程序，不隐式执行 shell 字符串；非零退出码记录在 output.exitCode，可交给 condition 判断。超时、启动失败和取消明确标记失败/取消。

## 调度语义

- 默认每 20 秒巡检，最多同时运行 2 张任务卡；同一流程中的节点按 DAG 逐个执行。工作流和普通任务共享并发额度。
- 自动巡检受 pause 控制，手动运行可在暂停自动巡检时进行，仍遵守并发、依赖和执行体冷却。
- 单执行体限流默认 300 秒起步，连续额度错误指数退避，上限 24 小时；成功后复位。冷却状态属于当前服务进程。
- 一张工作流可跨双执行体运行，每次实际调用前检查该节点执行体冷却。命中冷却时流程记录 rate_limited，卡片回到 todo；下轮从模板新建流程执行。
- 已通过节点的流程恢复仅适用于 human_gate；失败或额度错误后的重试会重新执行流程。包含外部副作用的节点应由流程编写者选择幂等命令。
- 父任务和项目专用流程必须属于同一项目；全局流程可复用。阻塞关系要求阻塞方 done 后才派发。
- Worktree 由服务显式创建在数据库同级 worktrees/<task_id>，分支默认 taskboard/<code>；不自动删除，便于验收代码。若提供已有分支，git 的冲突/存在错误会记录为运行失败。

## API 使用细节

创建资源返回 200；删除返回 `{ "deleted": true }`。Zod 校验错误为 400，找不到资源为 404，重复键/外键约束/运行状态冲突为 409。服务只监听 loopback，并校验 Host 与浏览器 Origin。API 面向本地可信客户端，不提供远程多租户鉴权。

`GET /api/dispatcher/status` 包含 `enabled`、`active`、`max_concurrency` 和 `cooldowns.{antigravity,codex}.{until,attempts,remaining_ms}`。清理冷却：`POST /api/dispatcher/clear-cooldown`，body 为 `{ "executor": "codex" }`。

SSE 通过命名事件广播，data 格式为 `{ "type": "task.updated", "data": {...}, "timestamp": "ISO" }`，初始写入 connected 注释，每 15 秒心跳。断线后客户端重取当前数据；Phase 1 没有历史事件回放。

Intake 配置：

```json
{
  "project_id": "UUID",
  "name": "Inbox",
  "type": "local_markdown_dir",
  "config_json": { "directory": "/absolute/inbox", "interval_sec": 60 }
}
```

```json
{
  "project_id": "UUID",
  "name": "Issues",
  "type": "github_issues",
  "config_json": { "repo": "owner/repository", "interval_sec": 60 }
}
```

```json
{
  "project_id": "UUID",
  "name": "Webhook",
  "type": "webhook",
  "config_json": {}
}
```

可选访问 token 由运行时传入 config_json.token，禁止提交真实凭证。通知 URL 为空时直接跳过；配置后 HTTP 超时/业务拒绝有明确错误记录。通知节点默认发送飞书 text 消息；可通过 `cardTemplate` 传飞书卡片对象，字符串字段支持同样的 `{{task.*}}` / `{{steps.*}}` 模板变量，发送为 interactive 消息。

## 验收命令

```sh
npm ci
npm run build
npm run typecheck
npm test
npm run format:check
npm run smoke
```

`npm run smoke` 使用独立子进程、临时数据库与随机空闲端口，验证 health/projects/events/占位首页，发送 SIGTERM 后确认退出码 0，最后删除临时文件，不接触真实任务库。测试无需执行真实 AI CLI、网络模型、飞书群或 GitHub 私有源。
