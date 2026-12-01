import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
const dir = mkdtempSync(join(tmpdir(), "agy-smoke-"));
const child = spawn(process.execPath, ["packages/server/dist/index.js"], {
  env: { ...process.env, PORT: "0", AGY_TASKBOARD_DB: join(dir, "smoke.db") },
  stdio: ["ignore", "pipe", "pipe"],
});
let logs = "",
  errors = "";
child.stderr.on("data", (d) => (errors += d));
const exited = new Promise((resolve, reject) => {
  child.once("error", reject);
  child.once("exit", (code, signal) => resolve({ code, signal }));
});
try {
  const base = await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Startup timed out: " + errors)),
      10000,
    );
    child.stdout.on("data", (d) => {
      logs += d;
      const match = logs.match(/http:\/\/127\.0\.0\.1:\d+/);
      if (match) {
        clearTimeout(timer);
        resolve(match[0]);
      }
    });
    child.once("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.once("exit", () => {
      clearTimeout(timer);
      reject(new Error("Exited before startup: " + errors));
    });
  });
  const health = await fetch(base + "/api/health");
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);
  console.log("GET /api/health → 200 ok=true");
  const projects = await fetch(base + "/api/projects");
  assert.equal(projects.status, 200);
  assert.equal((await projects.json())[0].key, "LOCAL");
  console.log("GET /api/projects → 200 LOCAL seeded");
  const controller = new AbortController();
  const events = await fetch(base + "/api/events", {
    signal: controller.signal,
  });
  assert.equal(events.status, 200);
  assert.match(events.headers.get("content-type"), /text\/event-stream/);
  const reader = events.body.getReader();
  assert.match(
    new TextDecoder().decode((await reader.read()).value),
    /connected/,
  );
  controller.abort();
  console.log("GET /api/events → 200 SSE connected");
  const page = await fetch(base + "/");
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Phase 1/);
  console.log("GET / → 200 Phase 1 placeholder");
  child.kill("SIGTERM");
  const exit = await Promise.race([
    exited,
    new Promise((_, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Shutdown timed out")),
        10000,
      );
      timer.unref();
    }),
  ]);
  assert.equal(exit.code, 0, errors);
  console.log("SIGTERM → exit 0; server stopped cleanly");
} finally {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await exited;
  }
  rmSync(dir, { recursive: true, force: true });
}
