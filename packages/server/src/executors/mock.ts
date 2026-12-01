import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { RateLimitError, type Adapter, type Execution } from "./types.js";
export interface MockStep {
  output?: string;
  error?: string;
  delay?: number;
  sessionId?: string;
}
export class MockAdapter implements Adapter {
  readonly calls: Execution[] = [];
  constructor(public steps: MockStep[] = []) {}
  async run(i: Execution) {
    this.calls.push(i);
    const step = this.steps.shift() ?? {};
    mkdirSync(dirname(i.logPath), { recursive: true });
    if (step.delay)
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          i.signal.removeEventListener("abort", abort);
          resolve();
        }, step.delay);
        const abort = () => {
          clearTimeout(timer);
          reject(new Error("Cancelled"));
        };
        i.signal.addEventListener("abort", abort, { once: true });
        if (i.signal.aborted) abort();
      });
    if (i.signal.aborted) throw new Error("Cancelled");
    if (step.error) {
      if (step.error === "429" || step.error === "quota")
        throw new RateLimitError(step.error);
      throw new Error(step.error);
    }
    const sessionId = step.sessionId ?? `mock-${this.calls.length}`,
      output = step.output ?? "Completed";
    i.onSession?.(sessionId);
    for (const text of [
      output.slice(0, output.length / 2),
      output.slice(output.length / 2),
    ]) {
      const chunk = JSON.stringify({ role: "assistant", text }) + "\n";
      appendFileSync(i.logPath, chunk);
      i.onChunk(chunk);
    }
    return { sessionId, output };
  }
}
