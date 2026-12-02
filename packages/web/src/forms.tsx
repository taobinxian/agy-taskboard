import { useState, useEffect, type FormEvent } from "react";
import type { Project, Workflow } from "@agy-taskboard/shared";
import { Modal, Field, Submit, ModelSelect } from "./ui";
import { statuses, priorities, executors, api } from "./api";
export type Mutate = (
  path: string,
  method?: string,
  body?: unknown,
  message?: string,
) => Promise<any>;
export function TaskForm({
  project,
  workflows,
  status,
  onClose,
  mutate,
}: {
  project: Project;
  workflows: Workflow[];
  status: string;
  onClose: () => void;
  mutate: Mutate;
}) {
  const [busy, setBusy] = useState(false);
  const [executor, setExecutor] = useState<"antigravity" | "codex">(
    project.default_executor,
  );
  const [model, setModel] = useState("");
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true);
    const result = await mutate(
      "/tasks",
      "POST",
      {
        project_id: project.id,
        title: f.get("title"),
        description: f.get("description"),
        status: f.get("status"),
        priority: f.get("priority"),
        executor: f.get("executor"),
        model: f.get("model") || null,
        effort: f.get("effort") || null,
        labels_json: String(f.get("labels"))
          .split(/[,，]/)
          .map((t) => t.trim())
          .filter(Boolean),
        workflow_id: f.get("workflow_id") || null,
        git_branch: f.get("git_branch") || null,
        use_worktree: f.get("use_worktree") === "on",
      },
      "议题已创建",
    );
    setBusy(false);
    if (result) onClose();
  }
  return (
    <Modal title="新建议题" onClose={onClose} wide>
      <form onSubmit={submit}>
        <div className="form-body">
          <Field label="议题标题">
            <input
              name="title"
              autoFocus
              required
              placeholder="要完成什么？"
              maxLength={300}
            />
          </Field>
          <Field label="描述 · Markdown">
            <textarea
              name="description"
              rows={4}
              placeholder="补充背景、交付目标和验收标准…"
            />
          </Field>
          <div className="form-grid">
            <Field label="初始状态">
              <select
                name="status"
                defaultValue={status === "in_progress" ? "todo" : status}
              >
                {statuses
                  .filter(([id]) => id !== "in_progress")
                  .map(([id, label]) => (
                    <option key={id} value={id}>
                      {label}
                    </option>
                  ))}
              </select>
            </Field>
            <Field label="优先级">
              <select name="priority" defaultValue="none">
                {priorities.map(([id, label]) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <fieldset className="executor-choice">
            <legend>交给谁执行</legend>
            {executors.map(([id, name]) => (
              <label key={id} className={id}>
                <input
                  type="radio"
                  name="executor"
                  value={id}
                  checked={executor === id}
                  onChange={() => {
                    setExecutor(id);
                    setModel("");
                  }}
                />
                <span>{id === "codex" ? "⌘" : "✧"}</span>
                <strong>{name}</strong>
                <small>
                  {id === "codex"
                    ? "直连编码执行（跳过规划）"
                    : "默认领取 · 规划、委派编码与跟进"}
                </small>
              </label>
            ))}
          </fieldset>
          <div className="form-grid">
            <Field label="模型（可选）">
              <ModelSelect
                name="model"
                executor={executor}
                value={model}
                onChange={setModel}
              />
            </Field>
            <Field label="推理档位">
              <select name="effort" defaultValue="">
                <option value="">默认</option>
                {["low", "medium", "high", "xhigh"].map((x) => (
                  <option key={x}>{x}</option>
                ))}
              </select>
            </Field>
            <Field label="标签">
              <input name="labels" placeholder="设计, 后端, 待验证" />
            </Field>
            <Field label="绑定工作流">
              <select name="workflow_id">
                <option value="">单卡直接执行</option>
                {workflows.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Git 分支">
              <input name="git_branch" placeholder="自动生成任务分支" />
            </Field>
            <label className="check-field">
              <input name="use_worktree" type="checkbox" />
              在独立 Worktree 中执行
            </label>
          </div>
        </div>
        <footer className="modal-footer">
          <span>新议题由你选择执行体，任务记录自动保留。</span>
          <button type="button" className="button" onClick={onClose}>
            取消
          </button>
          <Submit busy={busy}>创建议题</Submit>
        </footer>
      </form>
    </Modal>
  );
}
export function ProjectForm({
  workspace,
  onClose,
  mutate,
  onCreated,
}: {
  workspace: string;
  onClose: () => void;
  mutate: Mutate;
  onCreated: (id: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <Modal title="新建项目" onClose={onClose}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          setBusy(true);
          const p = await mutate(
            "/projects",
            "POST",
            Object.fromEntries(f),
            "项目已创建",
          );
          setBusy(false);
          if (p) {
            onCreated(p.id);
            onClose();
          }
        }}
      >
        <div className="form-body">
          <Field label="项目名称">
            <input name="name" required placeholder="例如：个人产品工作室" />
          </Field>
          <Field
            label="项目前缀"
            hint="大写字母开头，最多 16 位，用于生成任务编号。"
          >
            <input
              name="key"
              required
              pattern="[A-Z][A-Z0-9_]{0,15}"
              placeholder="STUDIO"
            />
          </Field>
          <Field label="工作区绝对路径">
            <input
              name="workspace_path"
              required
              defaultValue={workspace}
              placeholder="/Users/…/project"
            />
          </Field>
          <Field label="默认执行体">
            <select name="default_executor">
              {executors.map(([id, label]) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <footer className="modal-footer">
          <button type="button" className="button" onClick={onClose}>
            取消
          </button>
          <Submit busy={busy}>创建项目</Submit>
        </footer>
      </form>
    </Modal>
  );
}
export function Settings({
  onClose,
  mutate,
  onError,
}: {
  onClose: () => void;
  mutate: Mutate;
  onError: (e: unknown) => void;
}) {
  const [settings, setSettings] = useState<Record<string, any> | null>(null),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    api<Record<string, any>>("/settings").then(setSettings).catch(onError);
  }, [onError]);
  return (
    <Modal title="工作台设置" onClose={onClose}>
      {settings ? (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            setBusy(true);
            const result = await mutate(
              "/settings",
              "PATCH",
              {
                dispatcher_enabled: f.has("dispatcher_enabled"),
                poll_interval_sec: Number(f.get("poll_interval_sec")),
                max_concurrency: Number(f.get("max_concurrency")),
                rate_limit_backoff_sec: Number(f.get("rate_limit_backoff_sec")),
                feishu_webhook_url: f.get("feishu_webhook_url"),
                notify_on_review: f.has("notify_on_review"),
                notify_on_failure: f.has("notify_on_failure"),
                auto_plan_delegate_coding: f.has("auto_plan_delegate_coding"),
                max_auto_coding_rework: Number(
                  f.get("max_auto_coding_rework") ?? 1,
                ),
              },
              "设置已保存",
            );
            setBusy(false);
            if (result) onClose();
          }}
        >
          <div className="form-body">
            <label className="check-field">
              <input
                type="checkbox"
                name="dispatcher_enabled"
                defaultChecked={settings.dispatcher_enabled}
              />
              自动巡检并执行待办任务
            </label>
            <label className="check-field">
              <input
                type="checkbox"
                name="auto_plan_delegate_coding"
                defaultChecked={settings.auto_plan_delegate_coding !== false}
              />
              编码任务由 Antigravity 先规划，再委派 Codex 实施并跟进进度
            </label>
            <div className="form-grid">
              {[
                ["poll_interval_sec", "巡检间隔（秒）"],
                ["max_concurrency", "最大并发任务数"],
                ["rate_limit_backoff_sec", "限流初始退避（秒）"],
                ["max_auto_coding_rework", "编码自动跟进返工上限"],
              ].map(([key, label]) => (
                <Field key={key} label={label}>
                  <input
                    type="number"
                    name={key}
                    defaultValue={
                      settings[key] ??
                      (key === "max_auto_coding_rework" ? 1 : undefined)
                    }
                    min={
                      key === "max_concurrency"
                        ? 1
                        : key === "max_auto_coding_rework"
                          ? 0
                          : 0.05
                    }
                    max={
                      key === "max_concurrency"
                        ? 32
                        : key === "max_auto_coding_rework"
                          ? 5
                          : undefined
                    }
                    step={
                      key === "max_concurrency" ||
                      key === "max_auto_coding_rework"
                        ? 1
                        : 0.05
                    }
                    required
                  />
                </Field>
              ))}
            </div>
            <Field label="飞书 Webhook URL" hint="留空将跳过通知。">
              <input
                name="feishu_webhook_url"
                type="url"
                defaultValue={settings.feishu_webhook_url}
                placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/…"
              />
            </Field>
            <label className="check-field">
              <input
                type="checkbox"
                name="notify_on_review"
                defaultChecked={settings.notify_on_review}
              />
              任务进入审核时通知
            </label>
            <label className="check-field">
              <input
                type="checkbox"
                name="notify_on_failure"
                defaultChecked={settings.notify_on_failure}
              />
              执行失败时通知
            </label>
          </div>
          <footer className="modal-footer">
            <Submit busy={busy}>保存设置</Submit>
          </footer>
        </form>
      ) : (
        <div className="form-body">正在读取设置…</div>
      )}
    </Modal>
  );
}
