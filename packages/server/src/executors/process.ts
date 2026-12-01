import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  RateLimitError,
  isRateLimit,
  type Execution,
  type ExecutionResult,
} from "./types.js";
export async function runProcess(
  binary: string,
  args: string[],
  input: Execution,
  parse: (v: any) => { session?: string; text?: string; error?: string },
): Promise<ExecutionResult> {
  mkdirSync(dirname(input.logPath), { recursive: true });
  if (input.signal.aborted) throw new Error("Cancelled");
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      cwd: input.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    let buffer = "",
      output = "",
      stderr = "",
      sessionId: string | undefined,
      eventError = "",
      settled = false;
    const line = (s: string) => {
      if (!s.trim()) return;
      try {
        const v = parse(JSON.parse(s));
        if (v.session) {
          sessionId = v.session;
          input.onSession?.(v.session);
        }
        if (v.text) output += v.text + "\n";
        if (v.error) eventError += v.error;
      } catch {}
    };
    child.stdout.on("data", (data: Buffer) => {
      const text = data.toString();
      appendFileSync(input.logPath, text);
      input.onChunk(text);
      buffer += text;
      const lines = buffer.split("\n");
      buffer = lines.pop()!;
      lines.forEach(line);
    });
    child.stderr.on("data", (data: Buffer) => {
      const text = data.toString();
      stderr = (stderr + text).slice(-65536);
      appendFileSync(
        input.logPath,
        JSON.stringify({ type: "stderr", text }) + "\n",
      );
      input.onChunk(text);
    });
    let killTimer: NodeJS.Timeout | undefined;
    const signalGroup = (signal: NodeJS.Signals) => {
      try {
        if (process.platform === "win32") child.kill(signal);
        else if (child.pid) process.kill(-child.pid, signal);
      } catch {}
    };
    const abort = () => {
      signalGroup("SIGTERM");
      killTimer = setTimeout(() => signalGroup("SIGKILL"), 1000);
      killTimer.unref();
    };
    input.signal.addEventListener("abort", abort, { once: true });
    if (input.signal.aborted) abort();
    const finish = (error?: Error, code?: number | null) => {
      if (settled) return;
      settled = true;
      input.signal.removeEventListener("abort", abort);
      if (killTimer) clearTimeout(killTimer);
      if (buffer) line(buffer);
      if (input.signal.aborted) return reject(new Error("Cancelled"));
      if (error) return reject(error);
      const problem = stderr + "\n" + eventError;
      if (isRateLimit(problem)) return reject(new RateLimitError(problem));
      if (code !== 0 || eventError)
        return reject(new Error(problem || `Process exited ${code}`));
      resolve({ sessionId, output: output.trim() });
    };
    child.on("error", (e) => finish(e));
    child.on("close", (code) => finish(undefined, code));
  });
}
