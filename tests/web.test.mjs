import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../packages/server/dist/db/client.js";
import { createApp } from "../packages/server/dist/app.js";
test("built React app, JS/CSS assets and deep SPA route are served by the real backend", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agy-web-"));
  const app = createApp({ store: new Store(":memory:"), dataDir: dir });
  await app.listen(0);
  t.after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const home = await fetch(base + "/");
  const html = await home.text();
  assert.equal(home.status, 200);
  assert.match(html, /<div id="root"><\/div>/);
  const js = html.match(/src="([^"]+\.js)"/)[1],
    css = html.match(/href="([^"]+\.css)"/)[1];
  for (const [url, type] of [
    [js, "javascript"],
    [css, "css"],
  ]) {
    const response = await fetch(base + url);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), new RegExp(type));
    assert.ok((await response.text()).length > 100);
  }
  const deep = await fetch(base + "/projects/local/workflows");
  assert.equal(await deep.text(), html);
  const missing = await fetch(base + "/assets/does-not-exist.js");
  assert.equal(missing.status, 404);
  const modelsRes = await fetch(base + "/api/models");
  assert.equal(modelsRes.status, 200);
  const models = await modelsRes.json();
  assert.ok(models.antigravity.defaultModel);
  assert.ok(models.antigravity.models.length > 0);
  assert.ok(models.codex.defaultModel);
  assert.ok(models.codex.models.length > 0);
  const { GraphSchema } = await import("../packages/shared/dist/index.js");
  assert.ok(GraphSchema);
});
test("Sidecar manifest follows native UI schema and startup script supports reuse", () => {
  const manifest = JSON.parse(
    readFileSync("plugin/sidecars/taskboard/sidecar.json", "utf8"),
  );
  assert.equal(manifest.command, "/bin/sh");
  assert.deepEqual(manifest.args, ["../../scripts/start-server.sh"]);
  assert.equal(manifest.has_web_ui, true);
  assert.equal(manifest.restart_policy, "always");
  assert.equal(
    manifest.ui_config.views[0].entrypoint,
    "SIDECAR_UI_ENTRYPOINT_AUX_PANE",
  );
  assert.equal(manifest.ui_config.views[0].path, "/");
  assert.match(
    readFileSync("plugin/scripts/start-server.sh", "utf8"),
    /health/,
  );
});

test("workflow edge insertion preserves conditional branches and produces a valid DAG", async () => {
  const { insertNode, layout } = await import("../packages/web/src/graph.ts");
  const { GraphSchema } = await import("../packages/shared/dist/index.js");
  const base = {
    nodes: [
      { id: "review", type: "review", executor: "codex" },
      {
        id: "condition",
        type: "condition",
        expression: "steps.review.passed == true",
      },
      { id: "yes", type: "notify" },
      { id: "no", type: "human_gate" },
    ],
    edges: [
      { source: "review", target: "condition" },
      { source: "condition", target: "yes", branch: "true" },
      { source: "condition", target: "no", branch: "false" },
    ],
  };
  const branch = insertNode(base, "agent", 1);
  assert.equal(base.nodes.length, 4);
  assert.equal(
    branch.edges.find((e) => e.source === "condition" && e.branch === "true")
      .target,
    branch.nodes.at(-1).id,
  );
  assert.ok(GraphSchema.safeParse(branch).success);
  const diamond = insertNode(base, "condition", 0);
  assert.ok(GraphSchema.safeParse(diamond).success);
  assert.equal(diamond.nodes.length, 8);
  assert.equal(diamond.nodes.filter((n) => n.type === "merge").length, 1);
  const { positions } = layout(diamond);
  assert.equal(
    new Set([...positions.values()].map((p) => `${p.x},${p.y}`)).size,
    diamond.nodes.length,
  );
});

test("active cards can persist ordering without allowing execution-property mutation", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agy-order-"));
  const store = new Store(":memory:");
  store.setSettings({ dispatcher_enabled: false });
  const app = createApp({ store, dataDir: dir });
  const task = store.createTask({
    project_id: store.list("projects")[0].id,
    title: "Ordering",
    status: "in_progress",
  });
  await app.listen(0);
  t.after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const patch = async (body) =>
    fetch(base + "/api/tasks/" + task.id, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  assert.equal((await patch({ position: 1024 })).status, 200);
  assert.equal(store.get("tasks", task.id).position, 1024);
  assert.equal(store.get("tasks", task.id).status, "in_progress");
  assert.equal((await patch({ title: "Unsafe change" })).status, 409);
});

test("drag ordering remains deterministic when every card initially has position zero", async () => {
  const { planMove } = await import("../packages/web/src/board.ts");
  let tasks = ["a", "b", "c"].map((id) => ({
    id,
    project_id: "p",
    status: "backlog",
    position: 0,
  }));
  const changes = planMove(tasks, "c", "backlog", "a");
  for (const change of changes)
    tasks = tasks.map((t) =>
      t.id === change.id ? { ...t, ...change.patch } : t,
    );
  assert.deepEqual(
    tasks.toSorted((a, b) => a.position - b.position).map((t) => t.id),
    ["c", "a", "b"],
  );
  assert.deepEqual(planMove(tasks, "a", "backlog", "a"), []);
});

test("Sidecar reuses a healthy taskboard and stopping the wrapper leaves that service running", async (t) => {
  const { spawn } = await import("node:child_process");
  const dir = mkdtempSync(join(tmpdir(), "agy-sidecar-"));
  const app = createApp({ store: new Store(":memory:"), dataDir: dir });
  await app.listen(0);
  const port = app.server.address().port;
  const child = spawn("/bin/sh", ["plugin/scripts/start-server.sh"], {
    env: {
      ...process.env,
      PORT: String(port),
      AGY_TASKBOARD_DB: join(dir, "unused.db"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = new Promise((resolve) =>
    child.once("exit", (code, signal) => resolve({ code, signal })),
  );
  let stdout = "",
    stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGTERM");
    await exited;
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Reuse did not start: " + stderr)),
      5000,
    );
    child.stdout.on("data", (d) => {
      stdout += d;
      if (stdout.includes("reusing")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("exit", () => {
      clearTimeout(timer);
      reject(new Error("Wrapper exited before reuse: " + stderr));
    });
  });
  child.kill("SIGTERM");
  assert.equal((await exited).code, 0);
  const health = await fetch(`http://127.0.0.1:${port}/api/health`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).service, "agy-taskboard");
});

test("Sidecar bridge binds ANTIGRAVITY_SIDECAR_WEB_PORT, enforces UI token, rewrites HTML assets, and proxies API/SSE", async (t) => {
  const { spawn } = await import("node:child_process");
  const { createServer } = await import("node:net");
  const freePort = () =>
    new Promise((resolve, reject) => {
      const s = createServer();
      s.listen(0, "127.0.0.1", () => {
        const p = s.address().port;
        s.close((err) => (err ? reject(err) : resolve(p)));
      });
    });
  const dir = mkdtempSync(join(tmpdir(), "agy-sidecar-web-"));
  const app = createApp({ store: new Store(":memory:"), dataDir: dir });
  await app.listen(0);
  const upstreamPort = app.server.address().port;
  const sidecarPort = await freePort();
  const token = "sidecar-test-token";
  const child = spawn("/bin/sh", ["plugin/scripts/start-server.sh"], {
    env: {
      ...process.env,
      PORT: String(upstreamPort),
      ANTIGRAVITY_SIDECAR_WEB_PORT: String(sidecarPort),
      ANTIGRAVITY_SIDECAR_UI_TOKEN: token,
      AGY_TASKBOARD_DB: join(dir, "unused.db"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = new Promise((resolve) =>
    child.once("exit", (code, signal) => resolve({ code, signal })),
  );
  let stdout = "",
    stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGTERM");
    await exited;
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Sidecar bridge did not listen: " + stderr)),
      5000,
    );
    child.stdout.on("data", (d) => {
      stdout += d;
      if (stdout.includes(`[sidecar] listening on 127.0.0.1:${sidecarPort}`)) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("exit", () => {
      clearTimeout(timer);
      reject(new Error("Bridge exited early: " + stderr));
    });
  });
  const base = `http://127.0.0.1:${sidecarPort}`;
  const htmlRes = await fetch(`${base}/?token=${token}`);
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert.match(html, /<div id="root"><\/div>/);
  assert.match(html, new RegExp(`\\.js\\?token=${token}`));

  const preload = await fetch(`${base}/preload.js`);
  assert.equal(preload.status, 200);

  const project = app.store.list("projects")[0];
  const unauth = await fetch(`${base}/api/tasks`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ project_id: project.id, title: "No token" }),
  });
  assert.equal(unauth.status, 401);

  const created = await fetch(`${base}/api/tasks`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Sidecar-Token": token,
      Origin: "plugin://antigravity",
    },
    body: JSON.stringify({
      project_id: project.id,
      title: "Created via Sidecar",
    }),
  });
  assert.equal(created.status, 200);
  assert.equal((await created.json()).title, "Created via Sidecar");

  const ac = new AbortController();
  const sse = await fetch(`${base}/api/events?token=${token}`, {
    signal: ac.signal,
  });
  assert.equal(sse.status, 200);
  const reader = sse.body.getReader();
  const first = await reader.read();
  assert.match(new TextDecoder().decode(first.value), /: connected/);
  ac.abort();

  child.kill("SIGTERM");
  assert.equal((await exited).code, 0);
  assert.equal(
    (await fetch(`http://127.0.0.1:${upstreamPort}/api/health`)).status,
    200,
  );
});
