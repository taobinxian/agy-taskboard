import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface ModelOption {
  id: string;
  label: string;
}

export interface ExecutorModelCatalog {
  defaultModel: string;
  models: ModelOption[];
}

export interface ModelCatalog {
  antigravity: ExecutorModelCatalog;
  codex: ExecutorModelCatalog;
}

const FALLBACK_AGY_MODELS: ModelOption[] = [
  { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
  { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)" },
  { id: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)" },
  { id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)" },
  { id: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)" },
  { id: "gemini-4-carbon-medium", label: "Gemini 4 Carbon (Medium)" },
  { id: "gemini-4-carbon-low", label: "Gemini 4 Carbon (Low)" },
  { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)" },
  { id: "gemini-4-hydrogen-xhigh", label: "Gemini 4 Hydrogen (XHigh)" },
  { id: "gemini-4-hydrogen-medium", label: "Gemini 4 Hydrogen (Medium)" },
  { id: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen (Low)" },
  { id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)" },
  { id: "claude-opus-5-5-medium", label: "Claude Opus 5.5 (Medium)" },
  { id: "claude-opus-5-5-low", label: "Claude Opus 5.5 (Low)" },
  { id: "claude-sonnet-5-5-high", label: "Claude Sonnet 5.5 (High)" },
  { id: "claude-sonnet-5-5-medium", label: "Claude Sonnet 5.5 (Medium)" },
  { id: "claude-sonnet-5-5-low", label: "Claude Sonnet 5.5 (Low)" },
];

const FALLBACK_CODEX_MODELS: ModelOption[] = [
  { id: "gpt-6.2-sol", label: "gpt-6.2-sol" },
  { id: "gpt-6.1-sol", label: "gpt-6.1-sol" },
  { id: "gpt-6-astra", label: "gpt-6-astra" },
  { id: "gpt-6.1-terra", label: "gpt-6.1-terra" },
  { id: "gpt-6-sol", label: "gpt-6-sol" },
  { id: "gpt-5.6-sol", label: "gpt-5.6-sol" },
];

let cache: { at: number; data: ModelCatalog } | null = null;
const CACHE_TTL_MS = 5 * 60 * 1000;

async function discoverAntigravityModels(): Promise<ExecutorModelCatalog> {
  const defaultModel =
    process.env.AGY_DEFAULT_MODEL?.trim() ||
    process.env.AGY_MODEL?.trim() ||
    "gemini-4-neon-high";
  try {
    const { stdout } = await execFileAsync(
      "/opt/homebrew/bin/agy",
      ["models"],
      {
        timeout: 4500,
        maxBuffer: 512 * 1024,
      },
    );
    const cleaned = stdout
      .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")
      .replace(/[^\n]*\r/g, "");
    const seen = new Set<string>();
    const models: ModelOption[] = [];
    for (const rawLine of cleaned.split("\n")) {
      const line = rawLine.trim();
      const match = /^([a-z0-9][a-z0-9._-]{2,})\s{2,}(.+)$/.exec(line);
      if (!match) continue;
      const [, id, label] = match;
      if (seen.has(id)) continue;
      seen.add(id);
      models.push({ id, label: label.trim() });
    }
    if (models.length > 0) {
      return { defaultModel, models };
    }
  } catch {}
  return { defaultModel, models: FALLBACK_AGY_MODELS };
}

function discoverCodexModels(): ExecutorModelCatalog {
  const codexDir = join(homedir(), ".codex");
  let defaultModel = "gpt-6.2-sol";
  const seen = new Set<string>();
  const models: ModelOption[] = [];
  const push = (id: string, label?: string) => {
    const trimmed = id.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    models.push({ id: trimmed, label: label?.trim() || trimmed });
  };
  try {
    const toml = readFileSync(join(codexDir, "config.toml"), "utf8");
    const match = /^\s*model\s*=\s*"([^"]+)"/m.exec(toml);
    if (match?.[1]) {
      defaultModel = match[1].trim();
      push(defaultModel, `${defaultModel}（当前默认）`);
    }
  } catch {}
  try {
    const raw = JSON.parse(
      readFileSync(join(codexDir, "models_cache.json"), "utf8"),
    );
    const list = Array.isArray(raw)
      ? raw
      : Array.isArray(raw?.models)
        ? raw.models
        : [];
    for (const item of list) {
      const id = typeof item === "string" ? item : item?.slug || item?.id || "";
      const display =
        typeof item === "object" && item?.display_name
          ? `${item.display_name} (${id})`
          : id;
      if (id) push(id, display);
    }
  } catch {}
  if (models.length === 0) {
    for (const m of FALLBACK_CODEX_MODELS) push(m.id, m.label);
  }
  return { defaultModel, models };
}

export async function getAvailableModels(
  forceRefresh = false,
): Promise<ModelCatalog> {
  if (!forceRefresh && cache && Date.now() - cache.at < CACHE_TTL_MS) {
    return cache.data;
  }
  const [antigravity, codex] = await Promise.all([
    discoverAntigravityModels(),
    Promise.resolve(discoverCodexModels()),
  ]);
  const data: ModelCatalog = { antigravity, codex };
  cache = { at: Date.now(), data };
  return data;
}
