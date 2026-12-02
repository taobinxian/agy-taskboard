import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { runProcess } from "./process.js";
import type { Adapter, Execution } from "./types.js";

const TIERED_MODEL_PREFIXES = [
  "gemini-4-neon",
  "gemini-4-carbon",
  "gemini-4-hydrogen",
  "claude-opus-5-5",
  "claude-sonnet-5-5",
];

const DEFAULT_AGY_MODEL =
  process.env.AGY_DEFAULT_MODEL?.trim() ||
  process.env.AGY_MODEL?.trim() ||
  "gemini-4-neon-high";

function resolveModelArgs(
  model?: string | null,
  effort?: string | null,
  omitEffort = false,
): string[] {
  const m = model?.trim() || "";
  const e = omitEffort ? "" : effort?.trim() || "";
  // Always pass a valid --model when omitted so stale ~/.gemini/antigravity-cli/settings.json
  // entries never trigger "plan model not specified; you must specify a valid model".
  if (!m && !e) return ["--model", DEFAULT_AGY_MODEL];
  if (!m && e) return ["--model", `gemini-4-neon-${e}`];
  if (!e) return ["--model", m];
  if (/-(low|medium|high|xhigh)$/i.test(m)) return ["--model", m];
  if (TIERED_MODEL_PREFIXES.includes(m)) return ["--model", `${m}-${e}`];
  return ["--model", m, "--effort", e];
}

export class AntigravityAdapter implements Adapter {
  constructor(
    private binary = "/opt/homebrew/bin/agy",
    private brain = join(homedir(), ".gemini/antigravity-cli/brain"),
  ) {}
  args(i: Execution, omitEffort = false) {
    return [
      ...(i.resumeSessionId ? ["-r", i.resumeSessionId] : []),
      "-p",
      i.prompt,
      "--output-format",
      "stream-json",
      "--dangerously-skip-permissions",
      ...resolveModelArgs(i.model, i.effort, omitEffort),
    ];
  }
  private async runOnce(i: Execution, omitEffort: boolean) {
    let before = new Set<string>();
    try {
      before = new Set(readdirSync(this.brain));
    } catch {}
    let finalResponse: string | undefined;
    let deltaOutput = "";
    const result = await runProcess(
      this.binary,
      this.args(i, omitEffort),
      i,
      (v) => {
        const session =
          v.conversation_id ??
          v.session_id ??
          v.result?.conversation_id ??
          v.step_update?.conversation_id ??
          v.data?.conversation_id;
        if (
          v.event === "step_update" &&
          v.step_update?.step_type === "agent_response" &&
          typeof v.step_update?.text_delta === "string"
        ) {
          deltaOutput += v.step_update.text_delta;
        }
        if (v.event === "result" && typeof v.result?.response === "string") {
          finalResponse = v.result.response;
        }
        const legacyText =
          typeof v.result === "string"
            ? v.result
            : typeof v.text === "string"
              ? v.text
              : v.message?.content
                  ?.filter?.((c: any) => c.type === "text")
                  .map((c: any) => c.text)
                  .join("\n");
        const isResultError =
          v.event === "result" &&
          v.result?.status &&
          v.result.status !== "SUCCESS";
        const error =
          v.type === "error" || v.is_error || isResultError
            ? JSON.stringify(v)
            : undefined;
        return { session, text: legacyText, error };
      },
    );
    if (finalResponse !== undefined) {
      result.output = finalResponse.trim();
    } else if (!result.output && deltaOutput) {
      result.output = deltaOutput.trim();
    }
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
  async run(i: Execution) {
    try {
      return await this.runOnce(i, false);
    } catch (error) {
      if (
        i.effort &&
        /--effort is not supported|invalid model selection/i.test(String(error))
      ) {
        return await this.runOnce(i, true);
      }
      throw error;
    }
  }
}
