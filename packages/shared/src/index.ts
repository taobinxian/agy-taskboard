import { z } from "zod";
export const ExecutorSchema = z.enum(["antigravity", "codex"]);
export type Executor = z.infer<typeof ExecutorSchema>;
export const TaskStatusSchema = z.enum([
  "backlog",
  "todo",
  "in_progress",
  "review",
  "done",
]);
export const Id = z.string().uuid();
const dateFields = { created_at: z.string(), updated_at: z.string() };
export const ProjectInput = z
  .object({
    key: z.string().regex(/^[A-Z][A-Z0-9_]{0,15}$/),
    name: z.string().min(1),
    workspace_path: z.string().startsWith("/"),
    default_executor: ExecutorSchema.default("antigravity"),
    default_model: z.string().nullable().default(null),
  })
  .strict();
export const ProjectSchema = ProjectInput.extend({
  id: Id,
  seq_counter: z.number().int(),
  ...dateFields,
});
export type Project = z.infer<typeof ProjectSchema>;
export const TaskInput = z
  .object({
    project_id: Id,
    title: z.string().min(1),
    description: z.string().default(""),
    status: TaskStatusSchema.default("backlog"),
    priority: z
      .enum(["urgent", "high", "medium", "low", "none"])
      .default("none"),
    executor: ExecutorSchema.optional(),
    model: z.string().nullable().default(null),
    effort: z.enum(["low", "medium", "high", "xhigh"]).nullable().default(null),
    labels_json: z.array(z.string()).default([]),
    workflow_id: Id.nullable().default(null),
    git_branch: z.string().nullable().default(null),
    use_worktree: z.boolean().default(false),
    parent_task_id: Id.nullable().default(null),
    due_date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable()
      .default(null),
    position: z.number().finite().default(0),
    source_type: z
      .enum([
        "manual",
        "mcp",
        "webhook",
        "github_issue",
        "local_inbox",
        "intake_cron",
      ])
      .default("manual"),
    source_ref: z.string().nullable().default(null),
  })
  .strict();
export const TaskSchema = TaskInput.extend({
  id: Id,
  code: z.string(),
  executor: ExecutorSchema,
  ...dateFields,
});
export type Task = z.infer<typeof TaskSchema>;
export const TaskRunSchema = z.object({
  id: Id,
  task_id: Id,
  run_number: z.number().int(),
  executor: ExecutorSchema,
  model: z.string().nullable(),
  session_id: z.string().nullable(),
  resume_from_session_id: z.string().nullable(),
  status: z.enum([
    "queued",
    "running",
    "succeeded",
    "failed",
    "cancelled",
    "rate_limited",
  ]),
  trigger_reason: z.enum([
    "auto_poll",
    "manual_run",
    "review_rework",
    "workflow_node",
    "delegated_coding",
    "progress_followup",
  ]),
  prompt_snapshot: z.string(),
  summary: z.string().nullable(),
  log_path: z.string().nullable(),
  error_message: z.string().nullable(),
  started_at: z.string().nullable(),
  finished_at: z.string().nullable(),
});
export type TaskRun = z.infer<typeof TaskRunSchema>;
export const CommentInput = z
  .object({
    content: z.string().min(1),
    action: z.enum(["comment", "request_rework", "approve"]).default("comment"),
    author_type: z
      .enum(["user", "antigravity", "codex", "system"])
      .default("user"),
    author_name: z.string().default("User"),
    run_id: Id.nullable().default(null),
    resumeSession: z.boolean().default(false),
  })
  .strict();
export const TaskCommentSchema = CommentInput.omit({
  resumeSession: true,
}).extend({ id: Id, task_id: Id, created_at: z.string() });
export type TaskComment = z.infer<typeof TaskCommentSchema>;
export const RelationInput = z
  .object({
    target_task_id: Id,
    relation_type: z.enum(["blocks", "blocked_by", "relates_to"]),
  })
  .strict();
export const TaskRelationSchema = RelationInput.extend({
  id: Id,
  source_task_id: Id,
  created_at: z.string(),
});
export type TaskRelation = z.infer<typeof TaskRelationSchema>;
export const NodeSchema = z
  .object({
    id: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/),
    type: z.enum([
      "agent",
      "review",
      "condition",
      "merge",
      "shell",
      "human_gate",
      "notify",
    ]),
    executor: ExecutorSchema.optional(),
    model: z.string().optional(),
    promptTemplate: z.string().optional(),
    sandbox: z.literal("workspace-write").optional(),
    expression: z.string().optional(),
    command: z.string().optional(),
    args: z.array(z.string()).optional(),
    timeout_ms: z.number().int().min(1).max(3600000).optional(),
    message: z.string().optional(),
    cardTemplate: z.record(z.unknown()).optional(),
  })
  .strict();
export const GraphSchema = z
  .object({
    nodes: z.array(NodeSchema).min(1),
    edges: z.array(
      z
        .object({
          source: z.string(),
          target: z.string(),
          branch: z.enum(["true", "false"]).optional(),
        })
        .strict(),
    ),
  })
  .strict()
  .superRefine((g, ctx) => {
    const ids = new Set(g.nodes.map((n) => n.id));
    const fail = (message: string) =>
      ctx.addIssue({ code: z.ZodIssueCode.custom, message });
    if (ids.size !== g.nodes.length) fail("Duplicate node id");
    for (const e of g.edges) {
      if (!ids.has(e.source) || !ids.has(e.target))
        fail("Unknown edge endpoint");
      const from = g.nodes.find((n) => n.id === e.source);
      if ((from?.type === "condition") !== Boolean(e.branch))
        fail("Only condition edges must have branch true/false");
    }
    for (const n of g.nodes) {
      if (
        n.type === "condition" &&
        (!n.expression ||
          !["true", "false"].every((b) =>
            g.edges.some((e) => e.source === n.id && e.branch === b),
          ))
      )
        fail("Condition requires expression and both branches");
      if (n.type === "shell" && !n.command) fail("Shell requires command");
    }
    const indegree = new Map([...ids].map((id) => [id, 0]));
    for (const e of g.edges)
      indegree.set(e.target, (indegree.get(e.target) ?? 0) + 1);
    const q = [...ids].filter((id) => indegree.get(id) === 0);
    let seen = 0;
    while (q.length) {
      const id = q.shift()!;
      seen++;
      for (const e of g.edges.filter((e) => e.source === id)) {
        const degree = indegree.get(e.target)! - 1;
        indegree.set(e.target, degree);
        if (!degree) q.push(e.target);
      }
    }
    if (seen !== ids.size) fail("Workflow must be acyclic");
  });
export type Graph = z.infer<typeof GraphSchema>;
export type WorkflowNode = z.infer<typeof NodeSchema>;
export const WorkflowInput = z
  .object({
    project_id: Id.nullable().default(null),
    name: z.string().min(1),
    description: z.string().default(""),
    graph_json: GraphSchema,
  })
  .strict();
export const WorkflowSchema = WorkflowInput.extend({ id: Id, ...dateFields });
export type Workflow = z.infer<typeof WorkflowSchema>;
export const WorkflowRunSchema = z.object({
  id: Id,
  task_id: Id,
  workflow_id: Id,
  graph_json: GraphSchema,
  status: z.enum([
    "running",
    "paused",
    "succeeded",
    "failed",
    "cancelled",
    "rate_limited",
  ]),
  error_message: z.string().nullable(),
  created_at: z.string(),
  finished_at: z.string().nullable(),
});
export type WorkflowRun = z.infer<typeof WorkflowRunSchema>;
export const NodeRunSchema = z.object({
  id: Id,
  workflow_run_id: Id,
  node_id: z.string(),
  status: z.enum([
    "pending",
    "running",
    "paused",
    "succeeded",
    "skipped",
    "failed",
    "cancelled",
  ]),
  input_json: z.unknown(),
  output_json: z.unknown(),
  session_id: z.string().nullable(),
  started_at: z.string().nullable(),
  finished_at: z.string().nullable(),
});
export type NodeRun = z.infer<typeof NodeRunSchema>;
export const IntakeInput = z
  .object({
    project_id: Id,
    name: z.string().min(1),
    type: z.enum(["webhook", "github_issues", "local_markdown_dir"]),
    enabled: z.boolean().default(true),
    cron_expr: z.string().nullable().default(null),
    target_status: z.literal("backlog").default("backlog"),
    default_executor: ExecutorSchema.default("antigravity"),
    config_json: z
      .object({
        token: z.string().optional(),
        repo: z
          .string()
          .regex(/^[\w.-]+\/[\w.-]+$/)
          .optional(),
        directory: z.string().startsWith("/").optional(),
        interval_sec: z.number().min(1).optional(),
      })
      .strict()
      .default({}),
  })
  .strict()
  .superRefine((v, c) => {
    if (v.cron_expr)
      c.addIssue({
        code: "custom",
        message: "cron_expr is reserved; use config_json.interval_sec",
      });
    if (v.type === "github_issues" && !v.config_json.repo)
      c.addIssue({ code: "custom", message: "repo required" });
    if (v.type === "local_markdown_dir" && !v.config_json.directory)
      c.addIssue({ code: "custom", message: "directory required" });
  });
export const IntakeSourceSchema = IntakeInput.innerType().extend({
  id: Id,
  last_run_at: z.string().nullable(),
  ...dateFields,
});
export type IntakeSource = z.infer<typeof IntakeSourceSchema>;
export const SettingsPatch = z
  .object({
    dispatcher_enabled: z.boolean().optional(),
    poll_interval_sec: z.number().min(0.05).optional(),
    max_concurrency: z.number().int().min(1).max(32).optional(),
    rate_limit_backoff_sec: z.number().min(0.01).optional(),
    feishu_webhook_url: z.union([z.literal(""), z.string().url()]).optional(),
    notify_on_review: z.boolean().optional(),
    notify_on_failure: z.boolean().optional(),
    auto_plan_delegate_coding: z.boolean().optional(),
    max_auto_coding_rework: z.number().int().min(0).max(5).optional(),
  })
  .strict();
export const DispatcherStatusSchema = z.object({
  enabled: z.boolean(),
  active: z.array(z.object({ task_id: Id, executor: ExecutorSchema })),
  max_concurrency: z.number(),
  cooldowns: z.record(
    ExecutorSchema,
    z.object({
      until: z.number(),
      attempts: z.number(),
      remaining_ms: z.number(),
    }),
  ),
});
export type DispatcherStatus = z.infer<typeof DispatcherStatusSchema>;
export const SSEEventSchema = z.object({
  type: z.enum([
    "task.updated",
    "run.started",
    "run.chunk",
    "run.finished",
    "workflow.node.updated",
    "dispatcher.status",
    "intake.ingested",
  ]),
  data: z.unknown(),
  timestamp: z.string(),
});
export type SSEEvent = z.infer<typeof SSEEventSchema>;
