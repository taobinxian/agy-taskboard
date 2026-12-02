import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { readFileSync, statSync } from "node:fs";
import { resolve, extname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { timingSafeEqual } from "node:crypto";
import { z, ZodError } from "zod";
import {
  ProjectInput,
  TaskInput,
  WorkflowInput,
  IntakeInput,
  CommentInput,
  RelationInput,
  SettingsPatch,
  ExecutorSchema,
  type Task,
  type WorkflowRun,
} from "@agy-taskboard/shared";
import { Store, now } from "./db/client.js";
import { Events } from "./events.js";
import { Dispatcher } from "./engine/dispatcher.js";
import { CollectorManager } from "./intake/collector-manager.js";
import { getAvailableModels } from "./executors/models.js";
import { AntigravityAdapter } from "./executors/antigravity.js";
import { CodexAdapter } from "./executors/codex.js";
import { transcript } from "./executors/transcript.js";
import type { Adapter } from "./executors/types.js";
interface Options {
  store: Store;
  dataDir: string;
  adapters?: { antigravity: Adapter; codex: Adapter };
  home?: string;
  webDir?: string;
}
export function createApp(options: Options) {
  const { store } = options,
    events = new Events(),
    dispatcher = new Dispatcher(
      store,
      events,
      options.adapters ?? {
        antigravity: new AntigravityAdapter(),
        codex: new CodexAdapter(),
      },
      options.dataDir,
    ),
    collectors = new CollectorManager(store, events);
  const clients = new Set<ServerResponse>();
  let started = false;
  const json = (res: ServerResponse, value: unknown, status = 200) => {
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(JSON.stringify(value));
  };
  const guardTask = (id: string) => {
    const task = store.get<Task>("tasks", id);
    if (dispatcher.isActive(id) || task.status === "in_progress")
      throw Object.assign(
        new Error("Cancel active execution before changing task"),
        { status: 409 },
      );
    return task;
  };
  const server = createServer(async (req, res) => {
    try {
      // Local automation endpoint: browsers may only mutate from the same origin.
      if (
        req.headers.origin &&
        req.headers.origin !== `http://${req.headers.host}`
      )
        throw Object.assign(new Error("Cross-origin request denied"), {
          status: 403,
        });
      const host = req.headers.host ?? "";
      if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host))
        throw Object.assign(new Error("Invalid local Host"), { status: 403 });
      const url = new URL(req.url ?? "/", "http://127.0.0.1"),
        parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent),
        method = req.method ?? "GET";
      if (url.pathname === "/api/events" && method === "GET") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        res.write(": connected\n\n");
        clients.add(res);
        const send = (event: any) =>
          res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        events.on("event", send);
        const heartbeat = setInterval(
          () => res.write(": heartbeat\n\n"),
          15000,
        );
        heartbeat.unref();
        req.on("close", () => {
          clearInterval(heartbeat);
          events.off("event", send);
          clients.delete(res);
        });
        return;
      }
      const body = ["POST", "PATCH"].includes(method)
        ? await readBody(req)
        : {};
      const [, resource, id, action] = parts;
      let result: any;
      if (parts[0] !== "api") {
        if (method !== "GET")
          throw Object.assign(new Error("Not found"), { status: 404 });
        const web =
            options.webDir ??
            fileURLToPath(new URL("../../web/dist/", import.meta.url)),
          path = resolve(web, "." + url.pathname);
        if (path !== resolve(web) && !path.startsWith(resolve(web) + sep))
          throw Object.assign(new Error("Not found"), { status: 404 });
        if (
          extname(path) &&
          !(() => {
            try {
              return statSync(path).isFile();
            } catch {
              return false;
            }
          })()
        ) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Not found");
          return;
        }
        let target = path;
        try {
          if (!statSync(target).isFile()) target = resolve(web, "index.html");
        } catch {
          target = resolve(web, "index.html");
        }
        try {
          const data = readFileSync(target);
          res.writeHead(200, {
            "Content-Type":
              (
                {
                  ".html": "text/html; charset=utf-8",
                  ".js": "text/javascript",
                  ".css": "text/css",
                  ".svg": "image/svg+xml",
                  ".png": "image/png",
                  ".json": "application/json",
                } as Record<string, string>
              )[extname(target)] ?? "application/octet-stream",
          });
          res.end(data);
        } catch {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(
            '<!doctype html><html lang="zh-CN"><meta charset="UTF-8"><title>AGY Taskboard</title><h1>AGY Taskboard</h1><p>Phase 1 服务已就绪，前端待 Phase 2 接入。</p></html>',
          );
        }
        return;
      }
      if (resource === "health" && method === "GET")
        result = { ok: true, version: "0.1.0", service: "agy-taskboard" };
      else if (resource === "models" && method === "GET")
        result = await getAvailableModels(
          url.searchParams.get("refresh") === "1",
        );
      else if (resource === "dispatcher") {
        if (method === "GET" && id === "status") result = dispatcher.status();
        else if (method === "POST") {
          if (id === "pause" || id === "resume")
            store.setSettings({ dispatcher_enabled: id === "resume" });
          else if (id === "tick") await dispatcher.tick();
          else if (id === "clear-cooldown")
            dispatcher.clearCooldown(ExecutorSchema.parse(body.executor));
          else throw notFound();
          events.publish("dispatcher.status", dispatcher.status());
          result = dispatcher.status();
        } else throw notFound();
      } else if (resource === "settings") {
        if (method === "GET") result = store.settings();
        else if (method === "PATCH") {
          result = store.setSettings(SettingsPatch.parse(body));
          events.publish("dispatcher.status", dispatcher.status());
        } else throw notFound();
      } else if (resource === "projects") {
        if (method === "GET" && !id) result = store.list("projects");
        else if (method === "POST" && !id) result = store.createProject(body);
        else if (method === "PATCH" && id)
          result = store.update("projects", id, {
            ...ProjectInput.partial().parse(body),
            updated_at: now(),
          });
        else if (method === "DELETE" && id) {
          if (
            store
              .list<Task>("tasks", { project_id: id })
              .some((t) => dispatcher.isActive(t.id))
          )
            throw conflict("Cancel project executions first");
          store.transaction(() => {
            for (const task of store.list<Task>("tasks", { project_id: id }))
              for (const run of store.list("workflow_runs", {
                task_id: task.id,
              }))
                store.delete("workflow_runs", run.id);
            store.delete("projects", id);
          });
          result = { deleted: true };
        } else throw notFound();
      } else if (resource === "tasks") {
        if (!id && method === "GET") {
          result = store
            .list<Task>("tasks")
            .filter(
              (t) =>
                (!url.searchParams.get("projectId") ||
                  t.project_id === url.searchParams.get("projectId")) &&
                (!url.searchParams.get("status") ||
                  t.status === url.searchParams.get("status")) &&
                (!url.searchParams.get("executor") ||
                  t.executor === url.searchParams.get("executor")) &&
                (!url.searchParams.get("search") ||
                  `${t.code} ${t.title} ${t.description}`
                    .toLowerCase()
                    .includes(url.searchParams.get("search")!.toLowerCase())) &&
                (!url.searchParams.get("label") ||
                  t.labels_json.includes(url.searchParams.get("label")!)),
            )
            .sort((a, b) => a.position - b.position);
        } else if (!id && method === "POST") {
          if (body.status === "in_progress")
            throw conflict("Use /run to enter in_progress");
          result = store.createTask(body);
          events.publish("task.updated", result);
        } else if (id && !action && method === "GET") {
          result = {
            ...store.get("tasks", id),
            runs: store.runs(id),
            comments: store.list("task_comments", { task_id: id }),
            relations: store
              .list("task_relations")
              .filter(
                (r) => r.source_task_id === id || r.target_task_id === id,
              ),
            workflowRun:
              store.list("workflow_runs", { task_id: id }).at(-1) ?? null,
          };
        } else if (id && !action && method === "PATCH") {
          const positionOnly =
            Object.keys(body).length === 1 && Object.hasOwn(body, "position");
          if (!positionOnly) guardTask(id);
          const patch = TaskInput.omit({
            project_id: true,
            source_type: true,
            source_ref: true,
          })
            .partial()
            .parse(body);
          if (patch.status === "in_progress")
            throw conflict("Use /run to enter in_progress");
          const paused = store
            .list<WorkflowRun>("workflow_runs", { task_id: id })
            .some((w) => w.status === "paused");
          if (paused && !positionOnly)
            throw conflict("Resume or cancel paused workflow first");
          result = store.update("tasks", id, { ...patch, updated_at: now() });
          events.publish("task.updated", result);
        } else if (id && !action && method === "DELETE") {
          guardTask(id);
          store.delete("tasks", id);
          result = { deleted: true };
          events.publish("task.updated", { id, deleted: true });
        } else if (id && action === "run" && method === "POST") {
          const b = z
            .object({ resumeSessionId: z.string().min(1).optional() })
            .strict()
            .parse(body);
          guardTask(id);
          if (
            store
              .list("workflow_runs", { task_id: id })
              .some((r) => r.status === "paused")
          )
            throw conflict("Resume or cancel paused workflow first");
          result = dispatcher.run(id, b.resumeSessionId);
        } else if (id && action === "cancel" && method === "POST")
          result = await dispatcher.cancel(id);
        else if (id && action === "comments" && method === "POST") {
          const c = CommentInput.parse(body);
          store.get("tasks", id);
          if (c.action === "approve") guardTask(id);
          const { resumeSession, ...comment } = c;
          const runs = store.runs(id);
          if (c.run_id && !runs.some((r) => r.id === c.run_id))
            throw conflict("Run does not belong to task");
          result = store.create("task_comments", {
            ...comment,
            task_id: id,
            created_at: now(),
          });
          if (c.action === "request_rework") {
            await dispatcher.cancel(id);
            const previous = runs
              .filter(
                (r) =>
                  r.executor === store.get<Task>("tasks", id).executor &&
                  r.session_id,
              )
              .at(-1);
            store.setSettings({
              [`resume:${id}`]: resumeSession
                ? (previous?.session_id ?? null)
                : null,
            });
            store.update("tasks", id, { status: "todo", updated_at: now() });
          }
          if (c.action === "approve") {
            const paused = store
              .list<WorkflowRun>("workflow_runs", { task_id: id })
              .find((r) => r.status === "paused");
            if (paused) dispatcher.resumeWorkflow(paused.id);
            else
              store.update("tasks", id, { status: "done", updated_at: now() });
          }
          events.publish("task.updated", store.get("tasks", id));
        } else if (id && action === "relations" && method === "POST") {
          store.get("tasks", id);
          const rel = RelationInput.parse(body);
          if (rel.target_task_id === id)
            throw Object.assign(new Error("Cannot relate task to itself"), {
              status: 400,
            });
          result = store.create("task_relations", {
            ...rel,
            source_task_id: id,
            created_at: now(),
          });
        } else if (
          id &&
          action === "relations" &&
          parts[4] &&
          method === "DELETE"
        ) {
          const rel = store.get("task_relations", parts[4]);
          if (rel.source_task_id !== id) throw notFound();
          store.delete("task_relations", parts[4]);
          result = { deleted: true };
        } else throw notFound();
      } else if (resource === "runs" && id && method === "GET") {
        const run = store.get("task_runs", id);
        if (action === "transcript") result = transcript(run, options.home);
        else if (!action) result = run;
        else throw notFound();
      } else if (resource === "workflows") {
        if (method === "GET")
          result = id ? store.get("workflows", id) : store.list("workflows");
        else if (method === "POST" && !id)
          result = store.create("workflows", {
            ...WorkflowInput.parse(body),
            created_at: now(),
            updated_at: now(),
          });
        else if (method === "PATCH" && id)
          result = store.update("workflows", id, {
            ...WorkflowInput.partial().parse(body),
            updated_at: now(),
          });
        else if (method === "DELETE" && id) {
          store.delete("workflows", id);
          result = { deleted: true };
        } else throw notFound();
      } else if (resource === "workflow-runs" && id) {
        if (method === "GET")
          result = {
            ...store.get("workflow_runs", id),
            node_runs: store.list("workflow_node_runs", {
              workflow_run_id: id,
            }),
          };
        else if (method === "POST" && action === "resume")
          result = dispatcher.resumeWorkflow(id);
        else throw notFound();
      } else if (resource === "intakes") {
        if (method === "GET" && !id)
          result = store.list("intake_sources").map((s) => ({
            ...s,
            logs: store.list("intake_logs", { source_id: s.id }).slice(-50),
          }));
        else if (method === "POST" && !id)
          result = store.create("intake_sources", {
            ...IntakeInput.parse(body),
            last_run_at: null,
            created_at: now(),
            updated_at: now(),
          });
        else if (method === "PATCH" && id) {
          const existing = store.get("intake_sources", id);
          const {
            id: ignored,
            last_run_at,
            created_at,
            updated_at,
            ...input
          } = existing;
          const parsed = IntakeInput.parse({ ...input, ...body });
          result = store.update("intake_sources", id, {
            ...parsed,
            updated_at: now(),
          });
        } else if (method === "DELETE" && id) {
          store.delete("intake_sources", id);
          result = { deleted: true };
        } else if (method === "POST" && id && action === "trigger")
          result = await collectors.trigger(id);
        else throw notFound();
      } else if (
        resource === "webhooks" &&
        id === "intake" &&
        action &&
        method === "POST"
      ) {
        const source = store.get("intake_sources", action);
        if (source.type !== "webhook") throw notFound();
        const token = source.config_json.token;
        if (token) {
          const actual = Buffer.from(
              String(req.headers["x-intake-token"] ?? ""),
            ),
            expected = Buffer.from(token);
          if (
            actual.length !== expected.length ||
            !timingSafeEqual(actual, expected)
          )
            throw Object.assign(new Error("Invalid intake token"), {
              status: 401,
            });
        }
        result = collectors.ingest(source, body);
      } else throw notFound();
      json(res, result);
    } catch (error: any) {
      let status =
        error.status ??
        (error instanceof ZodError
          ? 400
          : typeof error.code === "string" &&
              error.code.startsWith("ERR_SQLITE")
            ? 409
            : 500);
      if (status === 500) console.error(error);
      json(
        res,
        { error: error instanceof ZodError ? error.issues : error.message },
        status,
      );
    }
  });
  return {
    server,
    store,
    events,
    dispatcher,
    collectors,
    async listen(port = 19900) {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });
      started = true;
      dispatcher.start();
      collectors.start();
    },
    async close() {
      await collectors.stop();
      await dispatcher.stop();
      for (const res of clients) res.end();
      if (started) {
        const closed = new Promise<void>((resolve, reject) =>
          server.close((e) => (e ? reject(e) : resolve())),
        );
        server.closeIdleConnections();
        await closed;
      }
      store.close();
    },
  };
}
function notFound() {
  return Object.assign(new Error("Not found"), { status: 404 });
}
function conflict(message: string) {
  return Object.assign(new Error(message), { status: 409 });
}
async function readBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 1048576)
      throw Object.assign(new Error("Request body too large"), { status: 413 });
    chunks.push(chunk);
  }
  try {
    return chunks.length
      ? JSON.parse(Buffer.concat(chunks).toString("utf8"))
      : {};
  } catch {
    throw Object.assign(new Error("Invalid JSON"), { status: 400 });
  }
}
