import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { Store } from "./db/client.js";
import { createApp } from "./app.js";
const dbPath =
  process.env.AGY_TASKBOARD_DB ??
  join(homedir(), ".agy-taskboard/taskboard.db");
const app = createApp({
  store: new Store(dbPath),
  dataDir:
    dbPath === ":memory:" ? join(homedir(), ".agy-taskboard") : dirname(dbPath),
});
await app.listen(Number(process.env.PORT ?? 19900));
console.log(
  `AGY Taskboard listening on http://127.0.0.1:${(app.server.address() as any).port}`,
);
let closing = false;
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
    if (closing) return;
    closing = true;
    app.close().then(
      () => {
        process.exitCode = 0;
      },
      (e) => {
        console.error(e);
        process.exitCode = 1;
      },
    );
  });
