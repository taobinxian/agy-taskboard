import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { runProcess } from "./process.js";
import type { Adapter, Execution } from "./types.js";
export class AntigravityAdapter implements Adapter {
  constructor(
    private binary = "/opt/homebrew/bin/agy",
    private brain = join(homedir(), ".gemini/antigravity-cli/brain"),
  ) {}
  args(i: Execution) {
    return [
      ...(i.resumeSessionId ? ["-r", i.resumeSessionId] : []),
      "-p",
      i.prompt,
      "--output-format",
      "stream-json",
      "--mode",
      "auto",
      "--dangerously-skip-permissions",
      ...(i.model ? ["--model", i.model] : []),
      ...(i.effort ? ["--effort", i.effort] : []),
    ];
  }
  async run(i: Execution) {
    let before = new Set<string>();
    try {
      before = new Set(readdirSync(this.brain));
    } catch {}
    const result = await runProcess(this.binary, this.args(i), i, (v) => ({
      session: v.conversation_id ?? v.session_id ?? v.data?.conversation_id,
      text:
        v.result ??
        v.text ??
        v.message?.content
          ?.filter?.((c: any) => c.type === "text")
          .map((c: any) => c.text)
          .join("\n"),
      error: v.type === "error" || v.is_error ? JSON.stringify(v) : undefined,
    }));
    if (!result.sessionId) {
      try {
        const newIds = readdirSync(this.brain).filter(
          (id) =>
            !before.has(id) && statSync(join(this.brain, id)).isDirectory(),
        );
        if (newIds.length === 1) {
          result.sessionId = newIds[0];
          i.onSession?.(newIds[0]);
        }
      } catch {}
    }
    return result;
  }
}
