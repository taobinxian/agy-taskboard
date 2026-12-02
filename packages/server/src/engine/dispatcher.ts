import { join } from "node:path";
import { mkdirSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import type {
  Task,
  TaskRun,
  Executor,
  WorkflowNode,
  WorkflowRun,
  DispatcherStatus,
} from "@agy-taskboard/shared";
import { Store, now } from "../db/client.js";
import { Events } from "../events.js";
import { WorkflowRunner } from "./workflow-runner.js";
import {
  RateLimitError,
  type Adapter,
  type ExecutionResult,
} from "../executors/types.js";
import { notify } from "../notify/feishu.js";
type Active = {
  executor: Executor;
  controller: AbortController;
  promise: Promise<void>;
};
export class Dispatcher {
  private active = new Map<string, Active>();
  private timer?: NodeJS.Timeout;
  private stopping = false;
  private ticking = false;
  private cooldowns: Record<Executor, { until: number; attempts: number }> = {
    antigravity: { until: 0, attempts: 0 },
    codex: { until: 0, attempts: 0 },
  };
  private runner: WorkflowRunner;
  constructor(
    readonly store: Store,
    readonly events: Events,
    private adapters: Record<Executor, Adapter>,
    private dataDir: string,
  ) {
    this.runner = new WorkflowRunner(
      store,
      events,
      (task, node, prompt, signal) =>
        this.executeAgent(task, node, prompt, signal, "workflow_node"),
    );
    // A crashed process cannot be safely resumed automatically. Preserve paused human gates.
    for (const run of store
      .list<TaskRun>("task_runs")
      .filter((r) => ["running", "queued"].includes(r.status)))
      store.update("task_runs", run.id, {
        status: "failed",
        error_message: "Server restarted during execution",
        finished_at: now(),
      });
    for (const run of store
      .list<WorkflowRun>("workflow_runs")
      .filter((r) => r.status === "running")) {
      store.update("workflow_runs", run.id, {
        status: "failed",
        error_message: "Server restarted during execution",
        finished_at: now(),
      });
      for (const n of store
        .list("workflow_node_runs", { workflow_run_id: run.id })
        .filter((n) => n.status === "running"))
        store.update("workflow_node_runs", n.id, {
          status: "failed",
          finished_at: now(),
        });
    }
    for (const task of store.list<Task>("tasks", { status: "in_progress" }))
      store.update("tasks", task.id, { status: "review", updated_at: now() });
  }
  start() {
    this.stopping = false;
    const schedule = () => {
      if (this.stopping) return;
      this.timer = setTimeout(async () => {
        try {
          await this.tick();
        } catch (e) {
          console.error("Dispatcher tick failed", e);
        }
        schedule();
      }, this.store.settings().poll_interval_sec * 1000);
      this.timer.unref();
    };
    schedule();
  }
  async stop() {
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
    for (const a of this.active.values()) a.controller.abort();
    await this.idle();
  }
  async idle() {
    while (this.active.size)
      await Promise.all([...this.active.values()].map((a) => a.promise));
  }
  status(): DispatcherStatus {
    return {
      enabled: this.store.settings().dispatcher_enabled,
      active: [...this.active].map(([task_id, a]) => ({
        task_id,
        executor: a.executor,
      })),
      max_concurrency: this.store.settings().max_concurrency,
      cooldowns: Object.fromEntries(
        Object.entries(this.cooldowns).map(([key, v]) => [
          key,
          { ...v, remaining_ms: Math.max(0, v.until - Date.now()) },
        ]),
      ) as DispatcherStatus["cooldowns"],
    };
  }
  clearCooldown(executor: Executor) {
    this.cooldowns[executor] = { until: 0, attempts: 0 };
    this.events.publish("dispatcher.status", this.status());
  }
  private limited(executor: Executor) {
    return this.cooldowns[executor].until > Date.now();
  }
  private backoff(executor: Executor) {
    const c = this.cooldowns[executor];
    c.attempts++;
    c.until =
      Date.now() +
      Math.min(
        86400000,
        this.store.settings().rate_limit_backoff_sec *
          1000 *
          2 ** Math.min(c.attempts - 1, 16),
      );
    this.events.publish("dispatcher.status", this.status());
  }
  private runnable(task: Task) {
    return !this.store.list("task_relations").some((r) => {
      const blocker =
        r.relation_type === "blocks" && r.target_task_id === task.id
          ? r.source_task_id
          : r.relation_type === "blocked_by" && r.source_task_id === task.id
            ? r.target_task_id
            : null;
      return (
        blocker && this.store.get<Task>("tasks", blocker).status !== "done"
      );
    });
  }
  async tick() {
    if (
      this.ticking ||
      this.stopping ||
      !this.store.settings().dispatcher_enabled
    )
      return;
    this.ticking = true;
    try {
      const tasks = this.store
        .list<Task>("tasks", { status: "todo" })
        .sort(
          (a, b) =>
            a.position - b.position || a.created_at.localeCompare(b.created_at),
        );
      for (const task of tasks) {
        if (this.active.size >= this.store.settings().max_concurrency) break;
        if (
          !this.active.has(task.id) &&
          !this.limited(task.executor) &&
          this.runnable(task)
        )
          this.launch(task, "auto_poll");
      }
    } finally {
      this.ticking = false;
    }
  }
  run(taskId: string, resumeSessionId?: string) {
    const task = this.store.get<Task>("tasks", taskId);
    this.ensureCapacity(task);
    if (task.status === "in_progress")
      throw Object.assign(new Error("Task already running"), { status: 409 });
    if (!this.runnable(task))
      throw Object.assign(new Error("Task is blocked"), { status: 409 });
    this.launch(task, "manual_run", resumeSessionId);
    return this.store.get("tasks", taskId);
  }
  private ensureCapacity(task: Task) {
    if (
      this.stopping ||
      this.active.has(task.id) ||
      this.active.size >= this.store.settings().max_concurrency ||
      this.limited(task.executor)
    )
      throw Object.assign(new Error("Executor busy or cooling down"), {
        status: 409,
      });
  }
  private launch(
    task: Task,
    reason: string,
    resumeSessionId?: string,
    workflowRunId?: string,
  ) {
    const controller = new AbortController();
    this.store.update("tasks", task.id, {
      status: "in_progress",
      updated_at: now(),
    });
    this.events.publish("task.updated", this.store.get("tasks", task.id));
    const work = Promise.resolve().then(async () => {
      let workflow: WorkflowRun | undefined;
      try {
        if (task.workflow_id) {
          workflow = workflowRunId
            ? this.store.get("workflow_runs", workflowRunId)
            : this.runner.create(task);
          const result = await this.runner.execute(
            workflow!.id,
            controller.signal,
            Boolean(workflowRunId),
          );
          if (result === "paused") return;
        } else {
          const runs = this.store.runs(task.id);
          const rework = this.store
            .list("task_comments", { task_id: task.id })
            .filter((c) => c.action === "request_rework")
            .at(-1);
          if (!resumeSessionId && rework) {
            const session = this.store
              .list("app_settings")
              .find((s) => s.key === `resume:${task.id}`)?.value;
            if (typeof session === "string") resumeSessionId = session;
          }
          if (
            task.executor === "antigravity" &&
            this.store.settings().auto_plan_delegate_coding !== false
          ) {
            await this.runAntigravityCoordinated(
              task,
              rework ? "review_rework" : reason,
              resumeSessionId,
              controller.signal,
            );
          } else {
            const prompt = this.buildTaskContext(task, runs);
            await this.executeAgent(
              task,
              { id: "task", type: "agent", executor: task.executor },
              prompt,
              controller.signal,
              rework ? "review_rework" : reason,
              resumeSessionId,
            );
          }
        }
        this.store.update("tasks", task.id, {
          status: "review",
          updated_at: now(),
        });
        if (this.store.settings().notify_on_review)
          await this.notification(
            `Ready for review: ${task.code} ${task.title}`,
          );
      } catch (error) {
        const limited = error instanceof RateLimitError;
        if (workflow)
          this.store.update("workflow_runs", workflow.id, {
            status: controller.signal.aborted
              ? "cancelled"
              : limited
                ? "rate_limited"
                : "failed",
            error_message: String(error),
            finished_at: now(),
          });
        this.store.update("tasks", task.id, {
          status: controller.signal.aborted
            ? "backlog"
            : limited
              ? "todo"
              : "review",
          updated_at: now(),
        });
        if (
          !limited &&
          !controller.signal.aborted &&
          this.store.settings().notify_on_failure
        )
          await this.notification(`Failed: ${task.code}: ${String(error)}`);
      } finally {
        this.active.delete(task.id);
        this.events.publish("task.updated", this.store.get("tasks", task.id));
        this.events.publish("dispatcher.status", this.status());
      }
    });
    this.active.set(task.id, {
      executor: task.executor,
      controller,
      promise: work,
    });
    this.events.publish("dispatcher.status", this.status());
  }
  private buildTaskContext(task: Task, runs: TaskRun[]) {
    return [
      `Task ${task.code}: ${task.title}`,
      task.description,
      task.labels_json.length ? `Labels: ${task.labels_json.join(", ")}` : "",
      ...runs
        .slice(-3)
        .map(
          (r) =>
            `Previous ${r.executor} run ${r.run_number}: ${r.summary ?? r.error_message ?? ""}`,
        ),
      ...this.store
        .list("task_comments", { task_id: task.id })
        .map((c) => `${c.author_name} (${c.action}): ${c.content}`),
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  private parseJsonTail(text: string): Record<string, any> | null {
    const fenced = [...text.matchAll(/```json\s*([\s\S]*?)```/gi)].at(-1);
    const candidates: string[] = [];
    if (fenced?.[1]) candidates.push(fenced[1].trim());
    const trimmed = text.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}"))
      candidates.push(trimmed);
    const lastBrace = trimmed.lastIndexOf("}");
    if (lastBrace > 0) {
      const firstBrace = trimmed.lastIndexOf("{", lastBrace);
      if (firstBrace >= 0)
        candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
    }
    for (const raw of candidates) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
          return parsed;
      } catch {}
    }
    return null;
  }
  private looksLikeCodingTask(task: Task) {
    const labelHit = task.labels_json.some((l) =>
      /^(编码|开发|前端|后端|全栈|bug|修复|重构|工程|测试|接口|代码|coding|code|dev|feat|fix|api|refactor|test|pr|mr)$/i.test(
        l.trim(),
      ),
    );
    if (labelHit) return true;
    const text = `${task.title}\n${task.description}`;
    return /(写代码|改代码|编码实现|实现功能|开发功能|接口开发|组件开发|页面开发|修\s*bug|修复\s*bug|单元测试|集成测试|代码重构|提交\s*(pr|mr)|implement\b|refactor\b|fix\s+bug|unit\s+test)/i.test(
      text,
    );
  }
  private addProgressComment(
    taskId: string,
    authorType: "antigravity" | "codex" | "system",
    authorName: string,
    content: string,
  ) {
    this.store.create("task_comments", {
      task_id: taskId,
      author_type: authorType,
      author_name: authorName,
      content,
      action: "comment",
      run_id: null,
      created_at: now(),
    });
    this.events.publish("task.updated", this.store.get("tasks", taskId));
  }
  private setActiveExecutor(taskId: string, executor: Executor) {
    const active = this.active.get(taskId);
    if (active) {
      active.executor = executor;
      this.events.publish("dispatcher.status", this.status());
    }
  }
  private async runAntigravityCoordinated(
    task: Task,
    reason: string,
    resumeSessionId: string | undefined,
    signal: AbortSignal,
  ) {
    const runs = this.store.runs(task.id);
    const context = this.buildTaskContext(task, runs);
    const planPrompt = [
      context,
      [
        "[Antigravity 任务领取与编排协议]",
        "1. 你是默认任务协调者，先判断本任务是否属于编码/工程实现/修 Bug/测试/重构类任务。",
        "2. 如果是编码任务：请先制定清晰的技术规划（目标、涉及文件/模块、实现步骤、验收标准），不要直接大规模改代码，交给后续的 Codex 实施；并在回复末尾附一个 JSON 代码块：",
        '```json\n{"is_coding": true, "plan": "简洁规划摘要", "codex_prompt": "给 Codex 的清晰实施指令与验收标准", "acceptance_criteria": ["验收项1"]}\n```',
        "3. 如果不是编码任务（如调研、文档整理、分析策划等）：请直接完成交付，并在末尾附：",
        '```json\n{"is_coding": false}\n```',
      ].join("\n"),
    ].join("\n\n");

    const planResult = await this.executeAgent(
      task,
      { id: "plan", type: "agent", executor: "antigravity" },
      planPrompt,
      signal,
      reason,
      resumeSessionId,
    );
    const parsedPlan = this.parseJsonTail(planResult.output);
    const isCoding =
      typeof parsedPlan?.is_coding === "boolean"
        ? parsedPlan.is_coding
        : this.looksLikeCodingTask(task);
    if (!isCoding) return;

    const planText =
      typeof parsedPlan?.plan === "string" && parsedPlan.plan.trim()
        ? parsedPlan.plan.trim()
        : planResult.output.trim();
    const criteria = Array.isArray(parsedPlan?.acceptance_criteria)
      ? parsedPlan.acceptance_criteria.filter(
          (item: unknown) => typeof item === "string" && item.trim(),
        )
      : [];
    let codexInstruction =
      typeof parsedPlan?.codex_prompt === "string" &&
      parsedPlan.codex_prompt.trim()
        ? parsedPlan.codex_prompt.trim()
        : `请按以下技术规划完成编码实现与验证：\n\n${planText}`;

    this.addProgressComment(
      task.id,
      "antigravity",
      "Antigravity",
      `已领取并识别为编码任务，完成实施规划，正在委派 **Codex** 实施编码：\n\n${planText}`,
    );

    const maxRework = Math.max(
      0,
      Number(this.store.settings().max_auto_coding_rework ?? 1),
    );
    let lastCodexSessionId =
      runs.filter((r) => r.executor === "codex" && r.session_id).at(-1)
        ?.session_id ?? undefined;
    let agySessionId = planResult.sessionId ?? resumeSessionId;

    for (let round = 0; round <= maxRework; round++) {
      this.setActiveExecutor(task.id, "codex");
      const codexPrompt = [
        `Task ${task.code}: ${task.title}`,
        task.description,
        `[Antigravity 实施规划]\n${planText}`,
        criteria.length
          ? `[验收标准]\n${criteria.map((c: string) => `- ${c}`).join("\n")}`
          : "",
        `[本轮 Codex 实施指令（第 ${round + 1} 轮）]\n${codexInstruction}`,
      ]
        .filter(Boolean)
        .join("\n\n");

      const codexResult = await this.executeAgent(
        task,
        {
          id: `codex_implement_${round + 1}`,
          type: "agent",
          executor: "codex",
        },
        codexPrompt,
        signal,
        "delegated_coding",
        round > 0 ? lastCodexSessionId : undefined,
      );
      if (codexResult.sessionId) lastCodexSessionId = codexResult.sessionId;

      this.setActiveExecutor(task.id, "antigravity");
      this.addProgressComment(
        task.id,
        "antigravity",
        "Antigravity",
        `Codex 已完成第 ${round + 1} 轮编码实施，Antigravity 正在跟进进度与验收核查。`,
      );

      const followupPrompt = [
        `Task ${task.code}: ${task.title}`,
        `[原规划]\n${planText}`,
        criteria.length
          ? `[验收标准]\n${criteria.map((c: string) => `- ${c}`).join("\n")}`
          : "",
        `[Codex 第 ${round + 1} 轮实施回报]\n${codexResult.output}`,
        [
          "[Antigravity 进度跟进与验收要求]",
          "请核查仓库中的实际改动、测试与验收标准，给出进度跟进结论，并在回复末尾附 JSON：",
          '```json\n{"completed": true, "summary": "进度与验收结论", "next_codex_prompt": ""}\n```',
          "若仍有必须修复的缺口，请将 completed 设为 false 并在 next_codex_prompt 中写明给 Codex 的补修指令。",
        ].join("\n"),
      ]
        .filter(Boolean)
        .join("\n\n");

      const followupResult = await this.executeAgent(
        task,
        {
          id: `progress_followup_${round + 1}`,
          type: "agent",
          executor: "antigravity",
        },
        followupPrompt,
        signal,
        "progress_followup",
        agySessionId,
      );
      if (followupResult.sessionId) agySessionId = followupResult.sessionId;

      const parsedFollowup = this.parseJsonTail(followupResult.output);
      const followupSummary =
        typeof parsedFollowup?.summary === "string" &&
        parsedFollowup.summary.trim()
          ? parsedFollowup.summary.trim()
          : followupResult.output.trim();
      const needsMore =
        parsedFollowup?.completed === false &&
        typeof parsedFollowup?.next_codex_prompt === "string" &&
        parsedFollowup.next_codex_prompt.trim().length > 0 &&
        round < maxRework;

      this.addProgressComment(
        task.id,
        "antigravity",
        "Antigravity",
        needsMore
          ? `进度跟进发现待补修项，已自动继续委派 Codex 进行第 ${round + 2} 轮修正：\n\n${followupSummary}`
          : `进度跟进完成，准备提交人工审核：\n\n${followupSummary}`,
      );

      if (!needsMore) break;
      codexInstruction = parsedFollowup.next_codex_prompt.trim();
    }
  }
  private async notification(text: string) {
    try {
      await notify(this.store, text);
    } catch (e) {
      console.error("Notification failed", e);
    }
  }
  private async executeAgent(
    task: Task,
    node: WorkflowNode,
    prompt: string,
    signal: AbortSignal,
    reason: string,
    resumeSessionId?: string,
  ): Promise<ExecutionResult> {
    const executor = node.executor ?? task.executor;
    if (this.limited(executor))
      throw new RateLimitError(`${executor} cooling down`);
    const run = this.store.create<TaskRun>("task_runs", {
      task_id: task.id,
      run_number: this.store.runs(task.id).length + 1,
      executor,
      model: node.model ?? task.model,
      session_id: null,
      resume_from_session_id: resumeSessionId ?? null,
      status: "running",
      trigger_reason: reason,
      prompt_snapshot: prompt,
      summary: null,
      log_path: null,
      error_message: null,
      started_at: now(),
      finished_at: null,
    });
    const logPath = join(this.dataDir, "runs", run.id + ".jsonl");
    this.store.update("task_runs", run.id, { log_path: logPath });
    this.events.publish("run.started", this.store.get("task_runs", run.id));
    try {
      let cwd = this.store.get("projects", task.project_id).workspace_path;
      if (task.use_worktree) {
        const path = join(this.dataDir, "worktrees", task.id);
        mkdirSync(join(this.dataDir, "worktrees"), { recursive: true });
        if (!existsSync(path))
          execFileSync(
            "git",
            [
              "worktree",
              "add",
              "-b",
              task.git_branch ?? `taskboard/${task.code}`,
              path,
            ],
            { cwd, stdio: "pipe" },
          );
        cwd = path;
      }
      const result = await this.adapters[executor].run({
        executor,
        prompt,
        cwd,
        model: node.model ?? task.model,
        effort: task.effort,
        resumeSessionId,
        logPath,
        signal,
        onChunk: (chunk) =>
          this.events.publish("run.chunk", { run_id: run.id, chunk }),
        onSession: (id) =>
          this.store.update("task_runs", run.id, { session_id: id }),
      });
      this.cooldowns[executor] = { until: 0, attempts: 0 };
      this.store.update("task_runs", run.id, {
        status: "succeeded",
        session_id: result.sessionId ?? null,
        summary: result.output,
        finished_at: now(),
      });
      return result;
    } catch (error) {
      const limited = error instanceof RateLimitError;
      if (limited) this.backoff(executor);
      this.store.update("task_runs", run.id, {
        status: signal.aborted
          ? "cancelled"
          : limited
            ? "rate_limited"
            : "failed",
        error_message: String(error),
        finished_at: now(),
      });
      throw error;
    } finally {
      this.events.publish("run.finished", this.store.get("task_runs", run.id));
    }
  }
  async cancel(taskId: string) {
    const active = this.active.get(taskId);
    if (active) {
      active.controller.abort();
      await active.promise;
    } else {
      for (const wr of this.store
        .list<WorkflowRun>("workflow_runs", { task_id: taskId })
        .filter((w) => w.status === "paused")) {
        this.store.update("workflow_runs", wr.id, {
          status: "cancelled",
          finished_at: now(),
        });
        for (const node of this.store
          .list("workflow_node_runs", { workflow_run_id: wr.id })
          .filter((n) => n.status === "paused"))
          this.store.update("workflow_node_runs", node.id, {
            status: "cancelled",
            finished_at: now(),
          });
      }
      this.store.update("tasks", taskId, {
        status: "backlog",
        updated_at: now(),
      });
    }
    return this.store.get("tasks", taskId);
  }
  resumeWorkflow(id: string) {
    const wr = this.store.get<WorkflowRun>("workflow_runs", id);
    if (wr.status !== "paused")
      throw Object.assign(new Error("Workflow is not paused"), { status: 409 });
    const task = this.store.get<Task>("tasks", wr.task_id);
    this.ensureCapacity(task);
    this.launch(task, "workflow_node", undefined, id);
    return this.store.get("workflow_runs", id);
  }
  isActive(taskId: string) {
    return this.active.has(taskId);
  }
}
