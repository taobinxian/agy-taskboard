import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  ExecutorSchema,
  TaskStatusSchema,
  Id,
  TaskInput,
} from "@agy-taskboard/shared";
export function createMcpServer(
  base = process.env.AGY_TASKBOARD_URL ?? "http://127.0.0.1:19900",
) {
  const server = new McpServer({ name: "agy-taskboard", version: "0.1.0" });
  async function api(path: string, method = "GET", body?: unknown) {
    const result = await fetch(base.replace(/\/$/, "") + "/api" + path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const data = await result.json();
    if (!result.ok)
      throw new Error(`HTTP ${result.status}: ${JSON.stringify(data)}`);
    return data;
  }
  const register = (
    name: string,
    description: string,
    shape: z.ZodRawShape,
    handler: (args: any) => Promise<any>,
  ) =>
    server.tool(name, description, shape, async (args: any) => {
      try {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(await handler(args)),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: String(error) }],
        };
      }
    });
  register("taskboard_list_projects", "List projects and workspaces", {}, () =>
    api("/projects"),
  );
  register(
    "taskboard_list_tasks",
    "Filter task cards",
    {
      projectId: Id.optional(),
      status: TaskStatusSchema.optional(),
      executor: ExecutorSchema.optional(),
    },
    (args) =>
      api(
        "/tasks?" +
          new URLSearchParams(
            Object.entries(args).filter(([, v]) => v !== undefined) as [
              string,
              string,
            ][],
          ),
      ),
  );
  register(
    "taskboard_create_task",
    "Create a task card",
    TaskInput.omit({ source_type: true, source_ref: true }).shape,
    (args) => api("/tasks", "POST", { ...args, source_type: "mcp" }),
  );
  register(
    "taskboard_get_task",
    "Read task with runs and comments",
    { id: Id },
    (a) => api(`/tasks/${a.id}`),
  );
  register(
    "taskboard_move_task",
    "Move task status",
    { id: Id, status: TaskStatusSchema },
    (a) => api(`/tasks/${a.id}`, "PATCH", { status: a.status }),
  );
  register(
    "taskboard_comment_and_rework",
    "Comment and optionally request rework",
    {
      id: Id,
      content: z.string().min(1),
      request_rework: z.boolean().default(false),
      resumeSession: z.boolean().default(false),
    },
    (a) =>
      api(`/tasks/${a.id}/comments`, "POST", {
        content: a.content,
        action: a.request_rework ? "request_rework" : "comment",
        resumeSession: a.resumeSession,
      }),
  );
  register(
    "taskboard_dispatcher_status",
    "Read dispatcher concurrency and cooldowns",
    {},
    () => api("/dispatcher/status"),
  );
  return server;
}
