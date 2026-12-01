import { spawn } from "node:child_process";
import { z } from "zod";
import type {
  WorkflowRun,
  Workflow,
  Task,
  NodeRun,
  WorkflowNode,
} from "@agy-taskboard/shared";
import { Store, now } from "../db/client.js";
import { Events } from "../events.js";
import { evaluate, template } from "./condition-eval.js";
import { notify } from "../notify/feishu.js";
import type { ExecutionResult } from "../executors/types.js";
export type RunAgent = (
  task: Task,
  node: WorkflowNode,
  prompt: string,
  signal: AbortSignal,
) => Promise<ExecutionResult>;
const reviewSchema = z.object({
  passed: z.boolean(),
  summary: z.string(),
  issues: z.array(z.string()),
});
export class WorkflowRunner {
  constructor(
    private store: Store,
    private events: Events,
    private agent: RunAgent,
  ) {}
  create(task: Task): WorkflowRun {
    const w = this.store.get<Workflow>("workflows", task.workflow_id!);
    const run = this.store.create<WorkflowRun>("workflow_runs", {
      task_id: task.id,
      workflow_id: w.id,
      graph_json: w.graph_json,
      status: "running",
      error_message: null,
      created_at: now(),
      finished_at: null,
    });
    for (const node of w.graph_json.nodes)
      this.store.create("workflow_node_runs", {
        workflow_run_id: run.id,
        node_id: node.id,
        status: "pending",
        input_json: null,
        output_json: null,
        session_id: null,
        started_at: null,
        finished_at: null,
      });
    return run;
  }
  private update(id: string, values: Record<string, unknown>) {
    const node = this.store.update<NodeRun>("workflow_node_runs", id, values);
    this.events.publish("workflow.node.updated", node);
    return node;
  }
  async execute(
    id: string,
    signal: AbortSignal,
    resume = false,
  ): Promise<"paused" | "succeeded"> {
    const run = this.store.get<WorkflowRun>("workflow_runs", id),
      task = this.store.get<Task>("tasks", run.task_id),
      graph = run.graph_json;
    if (resume) {
      if (run.status !== "paused")
        throw Object.assign(new Error("Workflow is not paused"), {
          status: 409,
        });
      for (const n of this.store
        .list<NodeRun>("workflow_node_runs", { workflow_run_id: id })
        .filter((n) => n.status === "paused"))
        this.update(n.id, {
          status: "succeeded",
          output_json: { approved: true },
          finished_at: now(),
        });
      this.store.update("workflow_runs", id, { status: "running" });
    }
    while (true) {
      if (signal.aborted) throw new Error("Cancelled");
      const nodes = this.store.list<NodeRun>("workflow_node_runs", {
        workflow_run_id: id,
      });
      const pending = nodes.filter((n) => n.status === "pending");
      if (!pending.length) {
        this.store.update("workflow_runs", id, {
          status: "succeeded",
          finished_at: now(),
        });
        return "succeeded";
      }
      let progress = false;
      for (const row of pending) {
        const incoming = graph.edges.filter((e) => e.target === row.node_id);
        const predecessors = incoming.map((e) =>
          nodes.find((n) => n.node_id === e.source)!,
        );
        if (
          predecessors.some((n) => !["succeeded", "skipped"].includes(n.status))
        )
          continue;
        const active =
          incoming.length === 0 ||
          incoming.some(
            (e, i) =>
              predecessors[i].status === "succeeded" &&
              (!e.branch || String(predecessors[i].output_json) === e.branch),
          );
        if (!active) {
          this.update(row.id, { status: "skipped", finished_at: now() });
          progress = true;
          break;
        }
        const steps = Object.fromEntries(
          nodes
            .filter((n) => n.status === "succeeded")
            .map((n) => {
              const output = n.output_json;
              return [
                n.node_id,
                {
                  ...(output && typeof output === "object" ? output : {}),
                  output,
                },
              ];
            }),
        );
        const previous = predecessors
          .filter((n) => n.status === "succeeded")
          .at(-1)?.output_json;
        const context = { task, steps, prev: { output: previous } };
        const node = graph.nodes.find((n) => n.id === row.node_id)!;
        this.update(row.id, {
          status: "running",
          input_json: context,
          started_at: now(),
        });
        if (node.type === "human_gate") {
          this.update(row.id, { status: "paused" });
          this.store.update("workflow_runs", id, { status: "paused" });
          this.store.update("tasks", task.id, {
            status: "review",
            updated_at: now(),
          });
          this.events.publish("task.updated", this.store.get("tasks", task.id));
          return "paused";
        }
        try {
          let output: any,
            session_id: string | null = null;
          switch (node.type) {
            case "agent":
            case "review": {
              let prompt = template(
                node.promptTemplate ??
                  "Task: {{task.title}}\n{{task.description}}\nPrevious: {{prev.output}}",
                context,
              );
              if (node.type === "review")
                prompt +=
                  '\nRespond ONLY with JSON: {"passed":boolean,"summary":string,"issues":string[]}';
              const result = await this.agent(task, node, prompt, signal);
              session_id = result.sessionId ?? null;
              output =
                node.type === "review"
                  ? reviewSchema.parse(
                      JSON.parse(
                        result.output.replace(/^```(?:json)?\s*|\s*```$/g, ""),
                      ),
                    )
                  : result.output;
              break;
            }
            case "condition":
              output = evaluate(node.expression!, context);
              break;
            case "merge":
              output = Object.fromEntries(
                predecessors
                  .filter((n) => n.status === "succeeded")
                  .map((n) => [n.node_id, n.output_json]),
              );
              break;
            case "notify":
              output = await notify(
                this.store,
                template(node.message ?? "{{task.title}}", context),
                signal,
                node.cardTemplate
                  ? renderCard(node.cardTemplate, context)
                  : undefined,
              );
              break;
            case "shell":
              output = await shell(node, task, context, this.store, signal);
              break;
          }
          this.update(row.id, {
            status: "succeeded",
            output_json: output,
            session_id,
            finished_at: now(),
          });
        } catch (error) {
          this.update(row.id, {
            status: signal.aborted ? "cancelled" : "failed",
            output_json: { error: String(error) },
            finished_at: now(),
          });
          throw error;
        }
        progress = true;
        break;
      }
      if (!progress) throw new Error("Workflow cannot make progress");
    }
  }
}
function shell(
  node: WorkflowNode,
  task: Task,
  context: any,
  store: Store,
  signal: AbortSignal,
): Promise<any> {
  const cwd = store.get("projects", task.project_id).workspace_path;
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error("Cancelled"));
    const child = spawn(
      node.command!,
      node.args?.map((a) => template(a, context)) ?? [],
      {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      },
    );
    let stdout = "",
      stderr = "",
      timedOut = false;
    const kill = (s: NodeJS.Signals) => {
      try {
        if (process.platform !== "win32" && child.pid)
          process.kill(-child.pid, s);
        else child.kill(s);
      } catch {}
    };
    let force: NodeJS.Timeout | undefined;
    const stop = () => {
      kill("SIGTERM");
      force = setTimeout(() => kill("SIGKILL"), 1000);
      force.unref();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, node.timeout_ms ?? 60000);
    signal.addEventListener("abort", stop, { once: true });
    child.stdout.on("data", (d) => (stdout = (stdout + d).slice(-1048576)));
    child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-1048576)));
    const cleanup = () => {
      clearTimeout(timer);
      if (force) clearTimeout(force);
      signal.removeEventListener("abort", stop);
    };
    child.on("error", (e) => {
      cleanup();
      reject(e);
    });
    child.on("close", (exitCode) => {
      cleanup();
      if (signal.aborted || timedOut)
        reject(new Error(timedOut ? "Shell timed out" : "Cancelled"));
      else resolve({ exitCode, stdout, stderr });
    });
  });
}

function renderCard(value: any, context: any): any {
  if (typeof value === "string") return template(value, context);
  if (Array.isArray(value)) return value.map((v) => renderCard(v, context));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, v]) => [key, renderCard(v, context)]),
    );
  return value;
}
