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
          const prompt = [
            `Task ${task.code}: ${task.title}`,
            task.description,
            ...runs
              .slice(-3)
              .map(
                (r) =>
                  `Previous ${r.executor} run ${r.run_number}: ${r.summary ?? r.error_message ?? ""}`,
              ),
            ...this.store
              .list("task_comments", { task_id: task.id })
              .map((c) => `${c.author_name} (${c.action}): ${c.content}`),
          ].join("\n\n");
          await this.executeAgent(
            task,
            { id: "task", type: "agent", executor: task.executor },
            prompt,
            controller.signal,
            rework ? "review_rework" : reason,
            resumeSessionId,
          );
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
