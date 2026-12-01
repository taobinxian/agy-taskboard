import type { Executor } from "@agy-taskboard/shared";
export interface Execution {
  executor: Executor;
  prompt: string;
  cwd: string;
  model?: string | null;
  effort?: string | null;
  resumeSessionId?: string;
  logPath: string;
  signal: AbortSignal;
  onChunk: (chunk: string) => void;
  onSession?: (id: string) => void;
}
export interface ExecutionResult {
  sessionId?: string;
  output: string;
}
export interface Adapter {
  run(input: Execution): Promise<ExecutionResult>;
}
export class RateLimitError extends Error {}
export const isRateLimit = (s: string) =>
  /\b429\b|rate.?limit|quota|usage.?limit|capacity|RESOURCE_EXHAUSTED/i.test(s);
