import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  ProjectInput,
  TaskInput,
  WorkflowInput,
  type Task,
  type TaskRun,
  type Project,
} from "@agy-taskboard/shared";
export const now = () => new Date().toISOString();
const tables = [
  "projects",
  "tasks",
  "task_runs",
  "task_comments",
  "task_relations",
  "workflows",
  "workflow_runs",
  "workflow_node_runs",
  "intake_sources",
  "intake_logs",
  "app_settings",
] as const;
export type Table = (typeof tables)[number];
const jsonFields = new Set([
  "labels_json",
  "graph_json",
  "input_json",
  "output_json",
  "config_json",
  "value",
]);
const booleanFields = new Set(["use_worktree", "enabled"]);
export class Store {
  readonly db: DatabaseSync;
  constructor(path: string, workspace = process.cwd()) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;",
    );
    this.db.exec(`
CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY,key TEXT UNIQUE NOT NULL,name TEXT NOT NULL,workspace_path TEXT NOT NULL,default_executor TEXT NOT NULL,default_model TEXT,seq_counter INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS workflows(id TEXT PRIMARY KEY,project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,name TEXT NOT NULL,description TEXT NOT NULL,graph_json TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY,project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,code TEXT UNIQUE NOT NULL,title TEXT NOT NULL,description TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN ('backlog','todo','in_progress','review','done')),priority TEXT NOT NULL,executor TEXT NOT NULL CHECK(executor IN ('antigravity','codex')),model TEXT,effort TEXT,labels_json TEXT NOT NULL,workflow_id TEXT REFERENCES workflows(id) ON DELETE SET NULL,git_branch TEXT,use_worktree INTEGER NOT NULL,parent_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,due_date TEXT,position REAL NOT NULL,source_type TEXT NOT NULL,source_ref TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS task_source_dedup ON tasks(project_id,source_ref) WHERE source_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS task_status ON tasks(status,position);
CREATE TABLE IF NOT EXISTS task_runs(id TEXT PRIMARY KEY,task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,run_number INTEGER NOT NULL,executor TEXT NOT NULL,model TEXT,session_id TEXT,resume_from_session_id TEXT,status TEXT NOT NULL,trigger_reason TEXT NOT NULL,prompt_snapshot TEXT NOT NULL,summary TEXT,log_path TEXT,error_message TEXT,started_at TEXT,finished_at TEXT,UNIQUE(task_id,run_number));
CREATE TABLE IF NOT EXISTS task_comments(id TEXT PRIMARY KEY,task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,author_type TEXT NOT NULL,author_name TEXT NOT NULL,content TEXT NOT NULL,action TEXT NOT NULL,run_id TEXT REFERENCES task_runs(id) ON DELETE SET NULL,created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS task_relations(id TEXT PRIMARY KEY,source_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,target_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,relation_type TEXT NOT NULL,created_at TEXT NOT NULL,CHECK(source_task_id != target_task_id),UNIQUE(source_task_id,target_task_id,relation_type));
CREATE TABLE IF NOT EXISTS workflow_runs(id TEXT PRIMARY KEY,task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE RESTRICT,graph_json TEXT NOT NULL,status TEXT NOT NULL,error_message TEXT,created_at TEXT NOT NULL,finished_at TEXT);
CREATE TABLE IF NOT EXISTS workflow_node_runs(id TEXT PRIMARY KEY,workflow_run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,node_id TEXT NOT NULL,status TEXT NOT NULL,input_json TEXT,output_json TEXT,session_id TEXT,started_at TEXT,finished_at TEXT,UNIQUE(workflow_run_id,node_id));
CREATE TABLE IF NOT EXISTS intake_sources(id TEXT PRIMARY KEY,project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,name TEXT NOT NULL,type TEXT NOT NULL,enabled INTEGER NOT NULL,cron_expr TEXT,target_status TEXT NOT NULL CHECK(target_status='backlog'),default_executor TEXT NOT NULL,config_json TEXT NOT NULL,last_run_at TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS intake_logs(id TEXT PRIMARY KEY,source_id TEXT REFERENCES intake_sources(id) ON DELETE CASCADE,source_ref TEXT,task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,status TEXT NOT NULL,error_message TEXT,created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS app_settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
PRAGMA user_version=1;
`);
    const defaults = {
      dispatcher_enabled: true,
      poll_interval_sec: 20,
      max_concurrency: 2,
      rate_limit_backoff_sec: 300,
      feishu_webhook_url: "",
      notify_on_review: true,
      notify_on_failure: true,
      auto_plan_delegate_coding: true,
      max_auto_coding_rework: 1,
    };
    for (const [key, value] of Object.entries(defaults))
      this.db
        .prepare("INSERT OR IGNORE INTO app_settings(key,value) VALUES(?,?)")
        .run(key, JSON.stringify(value));
    if (!this.list("projects").length) {
      this.createProject({
        key: "LOCAL",
        name: "Local workspace",
        workspace_path: workspace,
      });
      this.create("workflows", {
        ...WorkflowInput.parse({
          name: "AGY 规划 → Codex 编码 → AGY 跟进验收",
          graph_json: {
            nodes: [
              {
                id: "plan",
                type: "agent",
                executor: "antigravity",
                promptTemplate:
                  "请先分析任务并制定详细技术规划与验收标准：\n{{task.title}}\n{{task.description}}",
              },
              {
                id: "implement",
                type: "agent",
                executor: "codex",
                promptTemplate:
                  "请严格按照以下规划实施编码与测试：\n{{prev.output}}\n\n原始任务：{{task.description}}",
              },
              {
                id: "review",
                type: "review",
                executor: "antigravity",
                promptTemplate:
                  "请对照规划跟进核查 Codex 的实现进度与验收标准：\n规划：{{steps.plan.output}}\n实现：{{steps.implement.output}}",
              },
              {
                id: "check",
                type: "condition",
                expression: "steps.review.passed == true",
              },
              {
                id: "notify",
                type: "notify",
                message: "Review passed: {{task.title}}",
              },
              { id: "rework", type: "human_gate" },
            ],
            edges: [
              { source: "plan", target: "implement" },
              { source: "implement", target: "review" },
              { source: "review", target: "check" },
              { source: "check", target: "notify", branch: "true" },
              { source: "check", target: "rework", branch: "false" },
            ],
          },
        }),
        created_at: now(),
        updated_at: now(),
      });
    }
  }
  private table(table: Table) {
    if (!tables.includes(table)) throw new Error("Invalid table");
    return table;
  }
  private encode(key: string, value: any): any {
    return jsonFields.has(key)
      ? JSON.stringify(value)
      : booleanFields.has(key)
        ? Number(value)
        : value;
  }
  private decode(row: any): any {
    if (!row) return undefined;
    for (const key of Object.keys(row)) {
      if (jsonFields.has(key) && row[key] !== null)
        row[key] = JSON.parse(row[key]);
      if (booleanFields.has(key)) row[key] = Boolean(row[key]);
    }
    return row;
  }
  list<T = any>(table: Table, where: Record<string, unknown> = {}): T[] {
    this.table(table);
    const keys = Object.keys(where);
    this.columns(table, keys);
    return this.db
      .prepare(
        `SELECT * FROM ${table}${keys.length ? " WHERE " + keys.map((k) => `${k}=?`).join(" AND ") : ""}`,
      )
      .all(...keys.map((k) => this.encode(k, where[k])))
      .map((r) => this.decode(r));
  }
  get<T = any>(table: Table, id: string): T {
    const row = this.list<T>(table, { id })[0];
    if (!row)
      throw Object.assign(new Error(`${table} not found`), { status: 404 });
    return row;
  }
  private columns(table: Table, keys: string[]) {
    const valid = new Set(
      this.db
        .prepare(`PRAGMA table_info(${this.table(table)})`)
        .all()
        .map((c: any) => c.name),
    );
    if (keys.some((k) => !valid.has(k)))
      throw Object.assign(new Error("Unknown field"), { status: 400 });
  }
  create<T = any>(table: Table, fields: Record<string, any>): T {
    const row = { id: randomUUID(), ...fields };
    this.columns(table, Object.keys(row));
    const keys = Object.keys(row);
    this.db
      .prepare(
        `INSERT INTO ${this.table(table)} (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`,
      )
      .run(...keys.map((k) => this.encode(k, (row as any)[k])));
    return this.get(table, row.id);
  }
  update<T = any>(table: Table, id: string, fields: Record<string, any>): T {
    const existing = this.get(table, id);
    if (table === "tasks") this.validateTaskLinks({ ...existing, ...fields });
    const keys = Object.keys(fields);
    this.columns(table, keys);
    if (keys.length)
      this.db
        .prepare(
          `UPDATE ${this.table(table)} SET ${keys.map((k) => `${k}=?`).join(",")} WHERE id=?`,
        )
        .run(...keys.map((k) => this.encode(k, fields[k])), id);
    return this.get(table, id);
  }
  delete(table: Table, id: string) {
    this.get(table, id);
    this.db.prepare(`DELETE FROM ${this.table(table)} WHERE id=?`).run(id);
  }
  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  createProject(input: unknown): Project {
    return this.create("projects", {
      ...ProjectInput.parse(input),
      seq_counter: 0,
      created_at: now(),
      updated_at: now(),
    });
  }
  createTask(input: unknown): Task {
    const v = TaskInput.parse(input);
    return this.transaction(() => {
      this.validateTaskLinks(v);
      const p = this.get<Project>("projects", v.project_id);
      this.update("projects", p.id, {
        seq_counter: p.seq_counter + 1,
        updated_at: now(),
      });
      return this.create("tasks", {
        ...v,
        executor: v.executor ?? p.default_executor,
        model: v.model ?? p.default_model,
        code: `${p.key}-${p.seq_counter + 1}`,
        created_at: now(),
        updated_at: now(),
      });
    });
  }
  private validateTaskLinks(task: Partial<Task>) {
    const conflict = (message: string) => {
      throw Object.assign(new Error(message), { status: 409 });
    };
    if (task.parent_task_id) {
      let parent = this.get<Task>("tasks", task.parent_task_id);
      if (parent.project_id !== task.project_id)
        conflict("Parent task belongs to another project");
      const seen = new Set<string>();
      while (parent) {
        if (parent.id === task.id || seen.has(parent.id))
          conflict("Parent task cycle");
        seen.add(parent.id);
        if (!parent.parent_task_id) break;
        parent = this.get<Task>("tasks", parent.parent_task_id);
      }
    }
    if (task.workflow_id) {
      const workflow = this.get("workflows", task.workflow_id);
      if (workflow.project_id && workflow.project_id !== task.project_id)
        conflict("Workflow belongs to another project");
    }
  }
  runs(taskId: string): TaskRun[] {
    return this.list<TaskRun>("task_runs", { task_id: taskId }).sort(
      (a, b) => a.run_number - b.run_number,
    );
  }
  settings(): any {
    return Object.fromEntries(
      this.list<any>("app_settings").map((r) => [r.key, r.value]),
    );
  }
  setSettings(values: Record<string, any>) {
    for (const [key, value] of Object.entries(values))
      this.db
        .prepare(
          "INSERT INTO app_settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        )
        .run(key, JSON.stringify(value));
    return this.settings();
  }
  close() {
    this.db.close();
  }
}
