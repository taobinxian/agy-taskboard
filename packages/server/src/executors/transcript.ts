import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import type { TaskRun } from "@agy-taskboard/shared";
function find(dir: string, id: string): string | undefined {
  try {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) {
        const found = find(p, id);
        if (found) return found;
      } else if (
        name.startsWith("rollout-") &&
        name.includes(id) &&
        name.endsWith(".jsonl")
      )
        return p;
    }
  } catch {}
  return undefined;
}
function normalize(v: any): any[] {
  const p = v.payload ?? v.message ?? v;
  if (
    [
      "function_call",
      "function_call_output",
      "command_execution",
      "tool_call",
    ].includes(p.type)
  )
    return [
      {
        role: "tool",
        timestamp: v.timestamp ?? null,
        text: p.output ?? p.aggregated_output ?? p.arguments ?? "",
        toolCalls: [p],
      },
    ];
  if (v.type === "item.completed")
    return normalize({ ...v.item, timestamp: v.timestamp });
  const text =
    p.text ??
    (typeof p.content === "string"
      ? p.content
      : Array.isArray(p.content)
        ? p.content.map((c: any) => c.text ?? "").join("\n")
        : undefined) ??
    (typeof v.result === "string"
      ? v.result
      : typeof v.result?.response === "string"
        ? v.result.response
        : undefined);
  const toolCalls =
    p.tool_calls ??
    (Array.isArray(p.content)
      ? p.content.filter((c: any) =>
          ["tool_use", "tool_result"].includes(c.type),
        )
      : []);
  return text || toolCalls.length
    ? [
        {
          role: p.role ?? (v.type === "stderr" ? "system" : "assistant"),
          timestamp: v.timestamp ?? null,
          text: text ?? "",
          toolCalls,
        },
      ]
    : [];
}
export function transcript(run: TaskRun, home = homedir()) {
  const id = run.session_id;
  let source: string | undefined;
  if (id && /^[a-zA-Z0-9_-]+$/.test(id))
    source =
      run.executor === "antigravity"
        ? join(
            home,
            ".gemini/antigravity-cli/brain",
            id,
            ".system_generated/logs/transcript.jsonl",
          )
        : find(join(home, ".codex/sessions"), id);
  let messages: any[] = [];
  for (const path of [source, run.log_path]) {
    if (!path) continue;
    try {
      messages = readFileSync(path, "utf8")
        .split("\n")
        .flatMap((line) => {
          try {
            return normalize(JSON.parse(line));
          } catch {
            return line
              ? [{ role: "system", timestamp: null, text: line, toolCalls: [] }]
              : [];
          }
        });
      if (messages.length) {
        source = path;
        break;
      }
    } catch {}
  }
  return {
    messages,
    source: source ?? run.log_path,
    resumeCommand: id
      ? `${run.executor === "codex" ? "codex exec resume" : "agy -r"} '${id.replace(/'/g, "'\\''")}'`
      : null,
  };
}
