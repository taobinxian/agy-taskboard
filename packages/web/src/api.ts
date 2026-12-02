import type {
  Task,
  TaskRun,
  TaskComment,
  TaskRelation,
  WorkflowRun,
  NodeRun,
  IntakeSource,
} from "@agy-taskboard/shared";
export interface TaskDetail extends Task {
  runs: TaskRun[];
  comments: TaskComment[];
  relations: TaskRelation[];
  workflowRun: WorkflowRun | null;
}
export interface WorkflowDetail extends WorkflowRun {
  node_runs: NodeRun[];
}
export interface Intake extends IntakeSource {
  logs: {
    id: string;
    status: string;
    source_ref: string | null;
    error_message: string | null;
    created_at: string;
  }[];
}
export interface ModelOption {
  id: string;
  label: string;
}
export interface ModelCatalog {
  antigravity: { defaultModel: string; models: ModelOption[] };
  codex: { defaultModel: string; models: ModelOption[] };
}
export const DEFAULT_MODEL_CATALOG: ModelCatalog = {
  antigravity: {
    defaultModel: "gemini-4-neon-high",
    models: [
      { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
      { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)" },
      { id: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)" },
      { id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)" },
      { id: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)" },
      { id: "gemini-4-carbon-medium", label: "Gemini 4 Carbon (Medium)" },
      { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)" },
      { id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)" },
      { id: "claude-sonnet-5-5-high", label: "Claude Sonnet 5.5 (High)" },
    ],
  },
  codex: {
    defaultModel: "gpt-6.2-sol",
    models: [
      { id: "gpt-6.2-sol", label: "gpt-6.2-sol（当前默认）" },
      { id: "gpt-6.1-sol", label: "gpt-6.1-sol" },
      { id: "gpt-6-astra", label: "gpt-6-astra" },
      { id: "gpt-6.1-terra", label: "gpt-6.1-terra" },
      { id: "gpt-6-sol", label: "gpt-6-sol" },
      { id: "gpt-5.6-sol", label: "gpt-5.6-sol" },
    ],
  },
};
let cachedModels: Promise<ModelCatalog> | null = null;
export function fetchModelCatalog(): Promise<ModelCatalog> {
  if (!cachedModels) {
    cachedModels = api<ModelCatalog>("/models").catch(() => {
      cachedModels = null;
      return DEFAULT_MODEL_CATALOG;
    });
  }
  return cachedModels;
}
export interface Transcript {
  messages: {
    role: string;
    timestamp: string | null;
    text: string;
    toolCalls: unknown[];
  }[];
  resumeCommand: string | null;
  source: string | null;
}
const sidecarToken =
  typeof window !== "undefined"
    ? new URLSearchParams(window.location.search).get("token")
    : null;
export function withSidecarToken(url: string) {
  if (!sidecarToken) return url;
  return `${url}${url.includes("?") ? "&" : "?"}token=${encodeURIComponent(sidecarToken)}`;
}
export async function api<T = unknown>(
  path: string,
  method = "GET",
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(withSidecarToken("/api" + path), {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(sidecarToken ? { "X-Sidecar-Token": sidecarToken } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  const data = await response.json();
  if (!response.ok) {
    const error = data.error;
    throw new Error(
      Array.isArray(error)
        ? error
            .map(
              (e: { path: string[]; message: string }) =>
                `${e.path.join(".")}: ${e.message}`,
            )
            .join("；")
        : (error ?? `HTTP ${response.status}`),
    );
  }
  return data;
}
export const statuses = [
  ["backlog", "积压事项"],
  ["todo", "待办事项"],
  ["in_progress", "进行中"],
  ["review", "审核中"],
  ["done", "已完成"],
] as const;
export const priorities = [
  ["urgent", "紧急"],
  ["high", "高"],
  ["medium", "中"],
  ["low", "低"],
  ["none", "无优先级"],
] as const;
export const executors = [
  ["antigravity", "Antigravity"],
  ["codex", "Codex"],
] as const;
export const date = (value: string | null) =>
  value
    ? new Date(value).toLocaleString("zh-CN", {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "—";
export const duration = (start: string | null, end: string | null) =>
  start
    ? `${Math.max(0, Math.round(((end ? Date.parse(end) : Date.now()) - Date.parse(start)) / 1000))} 秒`
    : "未开始";
