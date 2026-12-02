import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  writeFileSync,
  mkdirSync,
  rmSync,
  readFileSync,
  chmodSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../packages/server/dist/db/client.js";
import { createApp } from "../packages/server/dist/app.js";
import { AntigravityAdapter } from "../packages/server/dist/executors/antigravity.js";
import { CodexAdapter } from "../packages/server/dist/executors/codex.js";
import { RateLimitError } from "../packages/server/dist/executors/types.js";
import { MockAdapter } from "../packages/server/dist/executors/mock.js";
import { transcript } from "../packages/server/dist/executors/transcript.js";
import { evaluate } from "../packages/server/dist/engine/condition-eval.js";
import { GraphSchema } from "../packages/shared/dist/index.js";
import { createMcpServer } from "../packages/mcp/dist/server.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
async function setup(t, steps = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agy-test-"));
  const store = new Store(join(dir, "test.db"), dir);
  store.setSettings({ poll_interval_sec: 9999 });
  const agy = new MockAdapter(steps.antigravity),
    codex = new MockAdapter(steps.codex);
  const app = createApp({
    store,
    adapters: { antigravity: agy, codex },
    dataDir: dir,
  });
  await app.listen(0);
  t.after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  async function request(path, method = "GET", body, expected = 200) {
    const r = await fetch(base + "/api" + path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const v = await r.json();
    assert.equal(r.status, expected, JSON.stringify(v));
    return v;
  }
  return {
    app,
    store,
    agy,
    codex,
    dir,
    base,
    request,
    project: store.list("projects")[0],
  };
}
const eventually = async (fn) => {
  for (let i = 0; i < 200; i++) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail("Timed out waiting for state");
};
test("CRUD validates input, increments codes, filters tasks, persists, and cascades", async (t) => {
  const s = await setup(t);
  const { request: r } = s;
  assert.equal(s.project.key, "LOCAL");
  assert.equal(s.store.list("workflows").length, 1);
  const p = await r("/projects", "POST", {
    key: "TEST",
    name: "Tests",
    workspace_path: s.dir,
  });
  const task = await r("/tasks", "POST", {
    project_id: p.id,
    title: "Hello",
    executor: "codex",
    labels_json: ["bug"],
  });
  assert.equal(task.code, "TEST-1");
  await r("/tasks/" + task.id, "PATCH", { title: "World", status: "todo" });
  assert.equal(
    (await r("/tasks?search=World&label=bug&executor=codex")).length,
    1,
  );
  await r("/tasks/" + task.id, "PATCH", { executor: "invalid" }, 400);
  await r(
    "/tasks/" + task.id + "/relations",
    "POST",
    { target_task_id: task.id, relation_type: "blocks" },
    400,
  );
  await r("/tasks/" + task.id, "DELETE");
  await r("/tasks/" + task.id, "GET", undefined, 404);
  await r("/projects/" + p.id, "DELETE");
  assert.equal(s.store.db.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
  assert.equal(
    s.store.db.prepare("PRAGMA journal_mode").get().journal_mode,
    "wal",
  );
});
test("card executor selection, independent cooldown, retry, summaries and session rework", async (t) => {
  const s = await setup(t, {
    antigravity: [{ error: "429" }, { output: "AGY OK" }],
    codex: [
      { output: "Initial summary", sessionId: "thread-first" },
      { output: "Reworked" },
    ],
  });
  const r = s.request;
  const a = await r("/tasks", "POST", {
    project_id: s.project.id,
    title: "A",
    executor: "antigravity",
    status: "todo",
  });
  const c = await r("/tasks", "POST", {
    project_id: s.project.id,
    title: "C",
    executor: "codex",
    status: "todo",
  });
  await s.app.dispatcher.tick();
  await s.app.dispatcher.idle();
  assert.equal(s.store.get("tasks", a.id).status, "todo");
  assert.equal(s.store.get("tasks", c.id).status, "review");
  assert.equal(s.store.runs(a.id)[0].status, "rate_limited");
  assert.ok(s.app.dispatcher.status().cooldowns.antigravity.remaining_ms > 0);
  assert.equal(s.app.dispatcher.status().cooldowns.codex.remaining_ms, 0);
  await r("/tasks/" + c.id + "/comments", "POST", {
    content: "Fix missing edge case",
    action: "request_rework",
    resumeSession: true,
  });
  await s.app.dispatcher.tick();
  await s.app.dispatcher.idle();
  assert.equal(s.codex.calls.length, 2);
  assert.equal(s.agy.calls.length, 1);
  assert.match(s.codex.calls[1].prompt, /Initial summary/);
  assert.match(s.codex.calls[1].prompt, /Fix missing edge case/);
  assert.equal(s.codex.calls[1].resumeSessionId, "thread-first");
  await r("/dispatcher/clear-cooldown", "POST", { executor: "antigravity" });
  await s.app.dispatcher.tick();
  await s.app.dispatcher.idle();
  assert.equal(s.store.get("tasks", a.id).status, "review");
});
function graph(passed) {
  return {
    nodes: [
      { id: "reviewer", type: "review", executor: "codex" },
      {
        id: "branch",
        type: "condition",
        expression: "steps.reviewer.passed == true",
      },
      { id: "yes", type: "agent", executor: "antigravity" },
      { id: "no", type: "agent", executor: "antigravity" },
      { id: "join", type: "merge" },
      { id: "approval", type: "human_gate" },
      { id: "notify", type: "notify" },
    ],
    edges: [
      { source: "reviewer", target: "branch" },
      { source: "branch", target: "yes", branch: "true" },
      { source: "branch", target: "no", branch: "false" },
      { source: "yes", target: "join" },
      { source: "no", target: "join" },
      { source: "join", target: "approval" },
      { source: "approval", target: "notify" },
    ],
  };
}
for (const passed of [true, false])
  test(`workflow ${passed} branch skips inactive path, merges and resumes human gate`, async (t) => {
    const s = await setup(t, {
      codex: [
        { output: JSON.stringify({ passed, summary: "Review", issues: [] }) },
      ],
    });
    const w = await s.request("/workflows", "POST", {
      name: "Branch test",
      graph_json: graph(passed),
    });
    const task = await s.request("/tasks", "POST", {
      project_id: s.project.id,
      title: "Workflow",
      workflow_id: w.id,
      status: "todo",
    });
    await s.app.dispatcher.tick();
    await s.app.dispatcher.idle();
    let detail = await s.request("/tasks/" + task.id);
    let wr = await s.request("/workflow-runs/" + detail.workflowRun.id);
    assert.equal(wr.status, "paused");
    assert.equal(detail.status, "review");
    assert.equal(
      wr.node_runs.find((n) => n.node_id === (passed ? "yes" : "no")).status,
      "succeeded",
    );
    assert.equal(
      wr.node_runs.find((n) => n.node_id === (passed ? "no" : "yes")).status,
      "skipped",
    );
    assert.equal(
      wr.node_runs.find((n) => n.node_id === "join").status,
      "succeeded",
    );
    assert.ok(wr.node_runs.find((n) => n.node_id === "reviewer").session_id);
    await s.request("/workflow-runs/" + wr.id + "/resume", "POST", {});
    await s.app.dispatcher.idle();
    wr = await s.request("/workflow-runs/" + wr.id);
    assert.equal(wr.status, "succeeded");
    assert.equal(
      wr.node_runs.find((n) => n.node_id === "notify").output_json.skipped,
      true,
    );
  });
test("cancel kills active execution and never marks it succeeded", async (t) => {
  const s = await setup(t, { codex: [{ delay: 5000 }] });
  const task = await s.request("/tasks", "POST", {
    project_id: s.project.id,
    title: "Cancel",
    executor: "codex",
    status: "todo",
  });
  await s.app.dispatcher.tick();
  await eventually(() => s.codex.calls.length === 1);
  await s.request("/tasks/" + task.id + "/cancel", "POST", {});
  await s.app.dispatcher.idle();
  assert.equal(s.store.runs(task.id)[0].status, "cancelled");
  assert.equal(s.store.get("tasks", task.id).status, "backlog");
});
test("webhook and local Markdown are authenticated, deduplicated, always backlog", async (t) => {
  const s = await setup(t);
  const r = s.request;
  const source = await r("/intakes", "POST", {
    project_id: s.project.id,
    name: "Webhook",
    type: "webhook",
    config_json: { token: "test-token" },
  });
  await r("/webhooks/intake/" + source.id, "POST", { title: "Untrusted" }, 401);
  for (let i = 0; i < 2; i++) {
    const response = await fetch(s.base + "/api/webhooks/intake/" + source.id, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-intake-token": "test-token",
      },
      body: JSON.stringify({
        source_ref: "ref:1",
        title: "Issue",
        status: "todo",
      }),
    });
    assert.equal(response.status, 200);
  }
  const inbox = join(s.dir, "inbox");
  mkdirSync(inbox);
  writeFileSync(join(inbox, "first.md"), "# Inbox note\nBody");
  const local = await r("/intakes", "POST", {
    project_id: s.project.id,
    name: "Local",
    type: "local_markdown_dir",
    config_json: { directory: inbox },
  });
  await r("/intakes/" + local.id + "/trigger", "POST", {});
  await r("/intakes/" + local.id + "/trigger", "POST", {});
  const tasks = await r("/tasks");
  assert.equal(tasks.length, 2);
  assert.ok(tasks.every((t) => t.status === "backlog"));
  assert.ok(s.store.list("intake_logs").some((l) => l.status === "duplicate"));
});
test("transcript prefers native sessions, normalizes tool calls and falls back to run log", async (t) => {
  const s = await setup(t);
  const task = s.store.createTask({
    project_id: s.project.id,
    title: "Transcript",
  });
  const id = "session-test",
    dir = join(s.dir, ".codex/sessions/2026/12/01");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `rollout-${id}.jsonl`),
    JSON.stringify({
      timestamp: "now",
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Native transcript" }],
      },
    }) + "\n",
  );
  const log = join(s.dir, "run.jsonl");
  writeFileSync(
    log,
    JSON.stringify({ role: "assistant", text: "Fallback" }) + "\n",
  );
  const run = { executor: "codex", session_id: id, log_path: log };
  assert.equal(transcript(run, s.dir).messages[0].text, "Native transcript");
  rmSync(dir, { recursive: true });
  assert.equal(transcript(run, s.dir).messages[0].text, "Fallback");
  assert.match(transcript(run, s.dir).resumeCommand, /codex exec resume/);
});
test("conditions reject executable code, and DAG validation rejects cycles", () => {
  assert.equal(
    evaluate("steps.review.passed == true && steps.test.exitCode == 0", {
      steps: { review: { passed: true }, test: { exitCode: 0 } },
    }),
    true,
  );
  assert.throws(() => evaluate("process.exit(1)", {}));
  assert.throws(() => evaluate("task.constructor", {}));
  assert.equal(
    GraphSchema.safeParse({
      nodes: [
        { id: "a", type: "merge" },
        { id: "b", type: "merge" },
      ],
      edges: [
        { source: "a", target: "b" },
        { source: "b", target: "a" },
      ],
    }).success,
    false,
  );
});
test("MCP official protocol exposes and calls all seven tools", async (t) => {
  const s = await setup(t);
  const server = createMcpServer(s.base);
  const client = new Client({ name: "test", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  const tools = await client.listTools();
  assert.equal(tools.tools.length, 7);
  const call = async (name, args = {}) => {
    const response = await client.callTool({ name, arguments: args });
    assert.ok(!response.isError, JSON.stringify(response));
    return JSON.parse(response.content[0].text);
  };
  assert.ok((await call("taskboard_list_projects")).length);
  const task = await call("taskboard_create_task", {
    project_id: s.project.id,
    title: "MCP card",
    executor: "codex",
  });
  assert.equal(task.source_type, "mcp");
  assert.equal((await call("taskboard_get_task", { id: task.id })).id, task.id);
  await call("taskboard_move_task", { id: task.id, status: "todo" });
  await call("taskboard_comment_and_rework", {
    id: task.id,
    content: "Rework",
    request_rework: true,
  });
  assert.ok((await call("taskboard_list_tasks", { executor: "codex" })).length);
  assert.equal((await call("taskboard_dispatcher_status")).enabled, true);
});

test("real adapter subprocesses parse split JSONL, extract sessions, log streams and classify quota", async (t) => {
  const s = await setup(t);
  const bin = join(s.dir, "executor");
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const args=process.argv.slice(2);if(args.includes('quota')){process.stderr.write('RESOURCE_EXHAUSTED quota');process.exitCode=1;}else if(args.includes('wait')){setInterval(()=>{},1000);}else if(args[0]==='exec'){process.stdout.write('{"type":"thread.started","thread_id":"native-thread"}\\n');setTimeout(()=>{process.stdout.write('{"type":"item.completed","item":{"type":"agent_message","text":"Codex output"}}\\n');},10);}else {process.stdout.write('{"conversation_id":"native-agy","text":"AGY output"}\\n');}
`.replaceAll("\\n", "\\n"),
  );
  chmodSync(bin, 0o755);
  const input = {
    executor: "codex",
    prompt: "hello",
    cwd: s.dir,
    logPath: join(s.dir, "proc.jsonl"),
    signal: new AbortController().signal,
    onChunk: () => {},
  };
  const codex = new CodexAdapter(bin),
    agy = new AntigravityAdapter(bin, join(s.dir, "brain"));
  assert.equal((await codex.run(input)).sessionId, "native-thread");
  assert.equal(
    (await agy.run({ ...input, executor: "antigravity" })).sessionId,
    "native-agy",
  );
  await assert.rejects(
    () => agy.run({ ...input, prompt: "quota" }),
    RateLimitError,
  );
  const controller = new AbortController();
  const pending = agy.run({
    ...input,
    prompt: "wait",
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(pending, /Cancelled/);
  assert.match(readFileSync(input.logPath, "utf8"), /thread.started/);
  assert.ok(
    codex
      .args({ ...input, resumeSessionId: "thread" }, "last")
      .includes("resume"),
  );
  assert.ok(agy.args({ ...input, resumeSessionId: "session" }).includes("-r"));
});
test("shell output feeds condition and failed process is recorded instead of hanging", async (t) => {
  const s = await setup(t);
  const w = await s.request("/workflows", "POST", {
    name: "Shell branch",
    graph_json: {
      nodes: [
        {
          id: "test",
          type: "shell",
          command: process.execPath,
          args: ["-e", 'process.stdout.write("ok");process.exitCode=2'],
        },
        {
          id: "check",
          type: "condition",
          expression: "steps.test.exitCode == 0",
        },
        { id: "good", type: "notify" },
        { id: "bad", type: "human_gate" },
      ],
      edges: [
        { source: "test", target: "check" },
        { source: "check", target: "good", branch: "true" },
        { source: "check", target: "bad", branch: "false" },
      ],
    },
  });
  const task = await s.request("/tasks", "POST", {
    project_id: s.project.id,
    title: "Shell test",
    workflow_id: w.id,
    status: "todo",
  });
  await s.app.dispatcher.tick();
  await s.app.dispatcher.idle();
  const wr = (await s.request("/tasks/" + task.id)).workflowRun;
  assert.equal(wr.status, "paused");
  const detail = await s.request("/workflow-runs/" + wr.id);
  assert.equal(
    detail.node_runs.find((n) => n.node_id === "test").output_json.exitCode,
    2,
  );
  assert.equal(
    detail.node_runs.find((n) => n.node_id === "test").output_json.stdout,
    "ok",
  );
});
test("persistence retains human gates and recovers interrupted runs visibly", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agy-persist-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "db.sqlite");
  let store = new Store(path, dir);
  const project = store.list("projects")[0];
  const task = store.createTask({
    project_id: project.id,
    title: "Interrupted",
    status: "in_progress",
  });
  store.close();
  store = new Store(path, dir);
  const app = createApp({ store, dataDir: dir });
  t.after(() => app.close());
  assert.equal(store.list("projects").length, 1);
  assert.equal(store.get("tasks", task.id).status, "review");
  const second = store.createTask({ project_id: project.id, title: "Next" });
  assert.equal(second.code, "LOCAL-2");
});
test("SSE publishes task updates and cleans up subscribers when disconnected", async (t) => {
  const s = await setup(t);
  const controller = new AbortController();
  const response = await fetch(s.base + "/api/events", {
    signal: controller.signal,
  });
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  const reader = response.body.getReader();
  assert.match(
    new TextDecoder().decode((await reader.read()).value),
    /connected/,
  );
  await s.request("/tasks", "POST", {
    project_id: s.project.id,
    title: "Stream test",
  });
  assert.match(
    new TextDecoder().decode((await reader.read()).value),
    /event: task.updated/,
  );
  controller.abort();
  await eventually(() => s.app.events.listenerCount("event") === 0);
});
test("manual run respects concurrency and task relations block automatic execution", async (t) => {
  const s = await setup(t, { codex: [{ delay: 100 }, { delay: 100 }] });
  s.store.setSettings({ max_concurrency: 1 });
  const parent = await s.request("/tasks", "POST", {
    project_id: s.project.id,
    title: "Blocker",
    executor: "codex",
    status: "todo",
  });
  const dependent = await s.request("/tasks", "POST", {
    project_id: s.project.id,
    title: "Blocked",
    executor: "codex",
    status: "todo",
  });
  await s.request("/tasks/" + parent.id + "/relations", "POST", {
    target_task_id: dependent.id,
    relation_type: "blocks",
  });
  await s.app.dispatcher.tick();
  await s.request("/tasks/" + parent.id + "/run", "POST", {}, 409);
  await s.app.dispatcher.idle();
  assert.equal(s.codex.calls.length, 1);
  await s.app.dispatcher.tick();
  await s.app.dispatcher.idle();
  assert.equal(s.codex.calls.length, 1);
  await s.request("/tasks/" + parent.id + "/comments", "POST", {
    content: "Accepted",
    action: "approve",
  });
  await s.app.dispatcher.tick();
  await s.app.dispatcher.idle();
  assert.equal(s.codex.calls.length, 2);
});
test("partial intake edits validate configuration and backlog invariant", async (t) => {
  const s = await setup(t);
  const source = await s.request("/intakes", "POST", {
    project_id: s.project.id,
    name: "Inbox",
    type: "webhook",
  });
  const updated = await s.request("/intakes/" + source.id, "PATCH", {
    name: "Renamed",
    enabled: false,
  });
  assert.equal(updated.enabled, false);
  await s.request(
    "/intakes/" + source.id,
    "PATCH",
    { target_status: "todo" },
    400,
  );
  await s.request(
    "/webhooks/intake/" + source.id,
    "POST",
    { source_ref: "x", title: "Blocked" },
    409,
  );
});

test("rework interrupts a live task and prevents stale execution from overwriting todo", async (t) => {
  const s = await setup(t, { codex: [{ delay: 5000 }, { output: "Fixed" }] });
  const task = await s.request("/tasks", "POST", {
    project_id: s.project.id,
    title: "Live rework",
    executor: "codex",
    status: "todo",
  });
  await s.app.dispatcher.tick();
  await eventually(() => s.codex.calls.length === 1);
  await s.request("/tasks/" + task.id + "/comments", "POST", {
    content: "Change requirement",
    action: "request_rework",
  });
  assert.equal(s.store.get("tasks", task.id).status, "todo");
  assert.equal(s.store.runs(task.id)[0].status, "cancelled");
  await s.app.dispatcher.tick();
  await s.app.dispatcher.idle();
  assert.equal(s.store.get("tasks", task.id).status, "review");
});
test("new cards cannot forge active status or cross-project parent/workflow links", async (t) => {
  const s = await setup(t);
  await s.request(
    "/tasks",
    "POST",
    { project_id: s.project.id, title: "Forged", status: "in_progress" },
    409,
  );
  const other = await s.request("/projects", "POST", {
    key: "OTHER",
    name: "Other",
    workspace_path: s.dir,
  });
  const parent = await s.request("/tasks", "POST", {
    project_id: other.id,
    title: "Parent",
  });
  await s.request(
    "/tasks",
    "POST",
    {
      project_id: s.project.id,
      title: "Wrong parent",
      parent_task_id: parent.id,
    },
    409,
  );
});
test("a paused workflow survives service restart and resumes exactly once", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agy-gate-")),
    path = join(dir, "db.sqlite");
  let store = new Store(path, dir);
  let app = createApp({
    store,
    dataDir: dir,
    adapters: { codex: new MockAdapter(), antigravity: new MockAdapter() },
  });
  store.create("workflows", {
    project_id: null,
    name: "Persistent approval",
    description: "",
    graph_json: {
      nodes: [
        { id: "gate", type: "human_gate" },
        { id: "after", type: "agent", executor: "codex" },
      ],
      edges: [{ source: "gate", target: "after" }],
    },
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });
  const workflow = store.list("workflows").at(-1);
  const task = store.createTask({
    project_id: store.list("projects")[0].id,
    title: "Gate",
    workflow_id: workflow.id,
    status: "todo",
  });
  await app.dispatcher.tick();
  await app.dispatcher.idle();
  const run = store.list("workflow_runs")[0];
  assert.equal(run.status, "paused");
  await app.close();
  store = new Store(path, dir);
  const adapter = new MockAdapter();
  app = createApp({
    store,
    dataDir: dir,
    adapters: { codex: adapter, antigravity: new MockAdapter() },
  });
  t.after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(store.get("workflow_runs", run.id).status, "paused");
  app.dispatcher.resumeWorkflow(run.id);
  assert.throws(() => app.dispatcher.resumeWorkflow(run.id));
  await app.dispatcher.idle();
  assert.equal(adapter.calls.length, 1);
  assert.equal(store.get("workflow_runs", run.id).status, "succeeded");
});
test("GitHub source ignores pull requests and deduplicates paged issues", async (t) => {
  const { CollectorManager } =
    await import("../packages/server/dist/intake/collector-manager.js");
  const { Events } = await import("../packages/server/dist/events.js");
  const store = new Store(":memory:");
  const source = store.create("intake_sources", {
    project_id: store.list("projects")[0].id,
    name: "GitHub",
    type: "github_issues",
    enabled: true,
    cron_expr: null,
    target_status: "backlog",
    default_executor: "codex",
    config_json: { repo: "owner/repo" },
    last_run_at: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });
  const old = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify([
        {
          title: "Issue",
          html_url: "https://github.com/owner/repo/issues/1",
          body: "Body",
        },
        {
          title: "PR",
          html_url: "https://github.com/owner/repo/pull/2",
          pull_request: {},
        },
      ]),
      { status: 200 },
    );
  const manager = new CollectorManager(store, new Events());
  try {
    await manager.trigger(source.id);
    await manager.trigger(source.id);
    assert.equal(store.list("tasks").length, 1);
    assert.equal(store.list("tasks")[0].status, "backlog");
    assert.equal(store.list("tasks")[0].source_type, "github_issue");
  } finally {
    globalThis.fetch = old;
    await manager.stop();
    store.close();
  }
});
test("malformed review output fails visibly without executing downstream nodes", async (t) => {
  const s = await setup(t, { codex: [{ output: "I approve (not JSON)" }] });
  const workflow = await s.request("/workflows", "POST", {
    name: "Malformed",
    graph_json: graph(true),
  });
  const task = await s.request("/tasks", "POST", {
    project_id: s.project.id,
    title: "Bad review",
    workflow_id: workflow.id,
    status: "todo",
  });
  await s.app.dispatcher.tick();
  await s.app.dispatcher.idle();
  const run = (await s.request("/tasks/" + task.id)).workflowRun;
  assert.equal(run.status, "failed");
  assert.match(run.error_message, /SyntaxError/);
  assert.equal(s.agy.calls.length, 0);
});

test("Antigravity transcript retains tool-only messages with structured toolCalls", async (t) => {
  const s = await setup(t);
  const path = join(
    s.dir,
    ".gemini/antigravity-cli/brain/agy-session/.system_generated/logs",
  );
  mkdirSync(path, { recursive: true });
  writeFileSync(
    join(path, "transcript.jsonl"),
    JSON.stringify({
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: "call-1",
          name: "shell",
          input: { command: "npm test" },
        },
      ],
    }) + "\n",
  );
  const result = transcript(
    { executor: "antigravity", session_id: "agy-session", log_path: null },
    s.dir,
  );
  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0].toolCalls[0].name, "shell");
});

test("notify supports configured Feishu cards and checks business errors", async () => {
  const { notify } = await import("../packages/server/dist/notify/feishu.js");
  const store = new Store(":memory:");
  store.setSettings({ feishu_webhook_url: "https://example.test/webhook" });
  const previous = globalThis.fetch;
  let payload;
  globalThis.fetch = async (_url, options) => {
    payload = JSON.parse(options.body);
    return new Response(JSON.stringify({ code: 0 }), { status: 200 });
  };
  try {
    await notify(store, "Fallback", undefined, {
      header: { title: { tag: "plain_text", content: "Card" } },
    });
    assert.equal(payload.msg_type, "interactive");
    assert.equal(payload.card.header.title.content, "Card");
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ code: 19001 }), { status: 200 });
    await assert.rejects(() => notify(store, "Rejected"), /rejected/);
  } finally {
    globalThis.fetch = previous;
    store.close();
  }
});

test("default Antigravity claim plans coding tasks, delegates to Codex, and follows up progress", async (t) => {
  const s = await setup(t, {
    antigravity: [
      {
        sessionId: "agy-plan-1",
        output:
          '已完成分析：\n```json\n{"is_coding": true, "plan": "修改接口并补测试", "codex_prompt": "实现 /api/ping 并加单测", "acceptance_criteria": ["接口返回 200", "单测通过"]}\n```',
      },
      {
        sessionId: "agy-plan-1",
        output:
          '```json\n{"completed": true, "summary": "已核查改动与测试，全部通过", "next_codex_prompt": ""}\n```',
      },
    ],
    codex: [
      {
        sessionId: "codex-impl-1",
        output: "已实现 /api/ping 并通过全部测试。",
      },
    ],
  });
  const task = await s.request("/tasks", "POST", {
    project_id: s.project.id,
    title: "实现健康检查扩展接口",
    description: "为服务端补齐接口与测试",
    status: "todo",
  });
  assert.equal(task.executor, "antigravity");
  await s.app.dispatcher.tick();
  await s.app.dispatcher.idle();
  assert.equal(s.store.get("tasks", task.id).status, "review");
  const runs = s.store.runs(task.id);
  assert.equal(runs.length, 3);
  assert.deepEqual(
    runs.map((r) => [r.executor, r.trigger_reason, r.status]),
    [
      ["antigravity", "auto_poll", "succeeded"],
      ["codex", "delegated_coding", "succeeded"],
      ["antigravity", "progress_followup", "succeeded"],
    ],
  );
  assert.match(s.codex.calls[0].prompt, /修改接口并补测试/);
  assert.match(s.codex.calls[0].prompt, /实现 \/api\/ping 并加单测/);
  assert.equal(s.agy.calls[1].resumeSessionId, "agy-plan-1");
  const comments = s.store.list("task_comments", { task_id: task.id });
  assert.equal(comments.length, 3);
  assert.match(comments[0].content, /委派 \*\*Codex\*\* 实施编码/);
  assert.match(comments[2].content, /已核查改动与测试，全部通过/);
});

test("Antigravity progress follow-up can trigger bounded automatic Codex rework", async (t) => {
  const s = await setup(t, {
    antigravity: [
      {
        sessionId: "agy-s2",
        output:
          '```json\n{"is_coding": true, "plan": "修复分页边界", "codex_prompt": "修复 limit=0 边界"}\n```',
      },
      {
        sessionId: "agy-s2",
        output:
          '```json\n{"completed": false, "summary": "缺少回归测试", "next_codex_prompt": "补充 limit=0 单元测试"}\n```',
      },
      {
        sessionId: "agy-s2",
        output:
          '```json\n{"completed": true, "summary": "补修后全部通过", "next_codex_prompt": ""}\n```',
      },
    ],
    codex: [
      { sessionId: "codex-s2", output: "已修复边界逻辑" },
      { sessionId: "codex-s2", output: "已补齐 limit=0 回归测试" },
    ],
  });
  const task = await s.request("/tasks", "POST", {
    project_id: s.project.id,
    title: "修复分页 bug",
    status: "todo",
  });
  await s.app.dispatcher.tick();
  await s.app.dispatcher.idle();
  assert.equal(s.store.get("tasks", task.id).status, "review");
  const runs = s.store.runs(task.id);
  assert.equal(runs.length, 5);
  assert.deepEqual(
    runs.map((r) => [r.executor, r.trigger_reason]),
    [
      ["antigravity", "auto_poll"],
      ["codex", "delegated_coding"],
      ["antigravity", "progress_followup"],
      ["codex", "delegated_coding"],
      ["antigravity", "progress_followup"],
    ],
  );
  assert.equal(s.codex.calls[1].resumeSessionId, "codex-s2");
  assert.match(s.codex.calls[1].prompt, /补充 limit=0 单元测试/);
});

test("non-coding task claimed by Antigravity completes directly without invoking Codex, and coding delegation respects Codex cooldown", async (t) => {
  const s = await setup(t, {
    antigravity: [
      { output: '已完成竞品调研报告。\n```json\n{"is_coding": false}\n```' },
      {
        output:
          '```json\n{"is_coding": true, "plan": "重构表单组件", "codex_prompt": "拆分表单状态"}\n```',
      },
    ],
    codex: [{ error: "429" }],
  });
  const research = await s.request("/tasks", "POST", {
    project_id: s.project.id,
    title: "整理外贸竞品调研文档",
    status: "todo",
  });
  await s.app.dispatcher.tick();
  await s.app.dispatcher.idle();
  assert.equal(s.store.get("tasks", research.id).status, "review");
  assert.equal(s.codex.calls.length, 0);
  assert.equal(s.store.runs(research.id).length, 1);

  const coding = await s.request("/tasks", "POST", {
    project_id: s.project.id,
    title: "重构前端表单组件",
    labels_json: ["前端"],
    status: "todo",
  });
  await s.app.dispatcher.tick();
  await s.app.dispatcher.idle();
  assert.equal(s.store.get("tasks", coding.id).status, "todo");
  assert.ok(s.app.dispatcher.status().cooldowns.codex.remaining_ms > 0);
  assert.equal(s.app.dispatcher.status().cooldowns.antigravity.remaining_ms, 0);
});

test("AntigravityAdapter omits --mode auto, maps bare effort cleanly, retries unsupported --effort, and parses real stream-json result.response", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agy-adapter-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = join(dir, "fake-agy.mjs");
  writeFileSync(
    fake,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--mode")) {
  console.error("unexpected --mode flag");
  process.exit(2);
}
if (args.includes("--effort")) {
  console.error('error: invalid model selection (--model "custom" --effort "high"): --effort is not supported for the current model');
  process.exit(1);
}
const modelIdx = args.indexOf("--model");
const model = modelIdx >= 0 ? args[modelIdx + 1] : "default";
console.log(JSON.stringify({ event: "init", conversation_id: "conv-real-1" }));
console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: "conv-real-1", step_type: "agent_response", text_delta: "OK:" + model } }));
console.log(JSON.stringify({ event: "result", result: { conversation_id: "conv-real-1", status: "SUCCESS", response: "OK:" + model + "\\n" } }));
`,
  );
  chmodSync(fake, 0o755);
  const adapter = new AntigravityAdapter(fake, join(dir, "brain"));

  // 1. Bare effort with no model maps to gemini-4-neon-high without --effort
  assert.deepEqual(
    adapter.args({
      executor: "antigravity",
      prompt: "hi",
      cwd: dir,
      model: null,
      effort: "high",
      logPath: join(dir, "1.jsonl"),
      signal: new AbortController().signal,
      onChunk: () => {},
    }),
    [
      "-p",
      "hi",
      "--output-format",
      "stream-json",
      "--dangerously-skip-permissions",
      "--model",
      "gemini-4-neon-high",
    ],
  );
  const r1 = await adapter.run({
    executor: "antigravity",
    prompt: "hi",
    cwd: dir,
    model: null,
    effort: "high",
    logPath: join(dir, "1.jsonl"),
    signal: new AbortController().signal,
    onChunk: () => {},
  });
  assert.equal(r1.sessionId, "conv-real-1");
  assert.equal(r1.output, "OK:gemini-4-neon-high");

  // 2. Custom model with unsupported --effort automatically retries without --effort
  const r2 = await adapter.run({
    executor: "antigravity",
    prompt: "hi",
    cwd: dir,
    model: "custom-model",
    effort: "high",
    logPath: join(dir, "2.jsonl"),
    signal: new AbortController().signal,
    onChunk: () => {},
  });
  assert.equal(r2.output, "OK:custom-model");

  // 3. No model and no effort falls back to explicit valid default model
  const r3 = await adapter.run({
    executor: "antigravity",
    prompt: "hi",
    cwd: dir,
    model: null,
    effort: null,
    logPath: join(dir, "3.jsonl"),
    signal: new AbortController().signal,
    onChunk: () => {},
  });
  assert.equal(r3.output, "OK:gemini-4-neon-high");
});
