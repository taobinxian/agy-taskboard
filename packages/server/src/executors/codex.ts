import { readFileSync, rmSync } from "node:fs";
import { runProcess } from "./process.js";
import type { Adapter, Execution } from "./types.js";
export class CodexAdapter implements Adapter {
  constructor(private binary = "/opt/homebrew/bin/codex") {}
  args(i: Execution, last: string) {
    return [
      "exec",
      ...(i.resumeSessionId ? ["resume"] : []),
      "--json",
      ...(!i.resumeSessionId ? ["-C", i.cwd, "-s", "workspace-write"] : []),
      "--skip-git-repo-check",
      ...(i.model ? ["-m", i.model] : []),
      ...(i.effort ? ["-c", `model_reasoning_effort="${i.effort}"`] : []),
      "-o",
      last,
      ...(i.resumeSessionId ? [i.resumeSessionId] : []),
      i.prompt,
    ];
  }
  async run(i: Execution) {
    const last = i.logPath + ".last";
    try {
      const result = await runProcess(
        this.binary,
        this.args(i, last),
        i,
        (v) => ({
          session: v.type === "thread.started" ? v.thread_id : undefined,
          text:
            v.type === "item.completed" && v.item?.type === "agent_message"
              ? v.item.text
              : undefined,
          error: ["error", "turn.failed"].includes(v.type)
            ? JSON.stringify(v)
            : undefined,
        }),
      );
      try {
        result.output = readFileSync(last, "utf8");
      } catch {}
      return result;
    } finally {
      rmSync(last, { force: true });
    }
  }
}
