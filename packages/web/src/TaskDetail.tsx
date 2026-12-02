import { useEffect, useState } from "react";
import Markdown from "react-markdown";
import {
  Play,
  Square,
  ChevronDown,
  ChevronRight,
  Copy,
  MessageSquare,
  GitBranch,
  Check,
  RotateCcw,
  Clock,
  ArrowUpRight,
  Link2,
  Trash2,
  Save,
  Terminal,
  LoaderCircle,
} from "lucide-react";
import type { Task, Workflow, TaskRun } from "@agy-taskboard/shared";
import {
  api,
  statuses,
  priorities,
  executors,
  date,
  duration,
  type TaskDetail,
  type Transcript,
  type WorkflowDetail,
} from "./api";
import { Modal, Field, ExecutorBadge, StatusDot, copy } from "./ui";
import type { Mutate } from "./forms";
export function TaskDetailView({
  id,
  tasks,
  workflows,
  mutate,
  revision,
  onClose,
  notify,
  onError,
}: {
  id: string;
  tasks: Task[];
  workflows: Workflow[];
  mutate: Mutate;
  revision: number;
  onClose: () => void;
  notify: (s: string, error?: boolean) => void;
  onError: (e: unknown) => void;
}) {
  const [task, setTask] = useState<TaskDetail | null>(null),
    [workflowRun, setWorkflowRun] = useState<WorkflowDetail | null>(null),
    [title, setTitle] = useState(""),
    [description, setDescription] = useState(""),
    [editing, setEditing] = useState(false),
    [comment, setComment] = useState(""),
    [resume, setResume] = useState(true),
    [relationTarget, setRelationTarget] = useState(""),
    [relationType, setRelationType] = useState("relates_to"),
    [busy, setBusy] = useState(false),
    [loadError, setLoadError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    api<TaskDetail>(`/tasks/${id}`, "GET", undefined, controller.signal)
      .then(async (t) => {
        setTask(t);
        setLoadError("");
        if (t.workflowRun)
          setWorkflowRun(
            await api<WorkflowDetail>(
              `/workflow-runs/${t.workflowRun.id}`,
              "GET",
              undefined,
              controller.signal,
            ),
          );
        else setWorkflowRun(null);
      })
      .catch((e) => {
        if (!controller.signal.aborted) {
          setLoadError(String(e));
          onError(e);
        }
      });
    return () => controller.abort();
  }, [id, revision, onError]);
  useEffect(() => {
    if (task && !editing) {
      setTitle(task.title);
      setDescription(task.description);
    }
  }, [task, editing]);
  if (!task)
    return (
      <Modal title="议题详情" onClose={onClose} wide>
        <div className="form-body">{loadError || "正在加载议题…"}</div>
      </Modal>
    );
  const locked =
    task.status === "in_progress" || workflowRun?.status === "paused";
  const patch = async (fields: Record<string, unknown>) =>
    mutate(`/tasks/${id}`, "PATCH", fields, "属性已更新");
  const reviewAction = async (action: string) => {
    if (action !== "approve" && !comment.trim()) {
      notify("请填写评论或返工意见。", true);
      return;
    }
    setBusy(true);
    const result = await mutate(
      `/tasks/${id}/comments`,
      "POST",
      {
        content:
          comment.trim() ||
          (workflowRun?.status === "paused"
            ? "通过审批，继续流程"
            : "验收通过"),
        action,
        resumeSession: resume,
      },
      action === "request_rework"
        ? "已打回待办"
        : action === "approve"
          ? "已提交验收结论"
          : "评论已发布",
    );
    setBusy(false);
    if (result) setComment("");
  };
  return (
    <Modal title={`${task.code} · 议题详情`} onClose={onClose} wide>
      <div className="detail-layout">
        <div className="detail-main">
          <div className="detail-status">
            <StatusDot status={task.status} />
            {statuses.find(([value]) => value === task.status)?.[1]}
            <span>/</span>
            <ExecutorBadge executor={task.executor} />
          </div>
          {editing ? (
            <div className="detail-editor">
              <input
                aria-label="编辑议题标题"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
              <textarea
                aria-label="编辑议题描述"
                rows={8}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
              <div className="inline-actions">
                <button className="button" onClick={() => setEditing(false)}>
                  取消
                </button>
                <button
                  className="button primary"
                  disabled={!title.trim() || busy}
                  onClick={async () => {
                    setBusy(true);
                    const result = await mutate(
                      `/tasks/${id}`,
                      "PATCH",
                      { title, description },
                      "议题已保存",
                    );
                    setBusy(false);
                    if (result) setEditing(false);
                  }}
                >
                  <Save size={14} />
                  保存内容
                </button>
              </div>
            </div>
          ) : (
            <>
              <h1 className="detail-title">{task.title}</h1>
              <div className="markdown description">
                {task.description ? (
                  <Markdown>{task.description}</Markdown>
                ) : (
                  <p className="muted">为这个议题补充背景与验收标准…</p>
                )}
              </div>
              <button
                className="text-button"
                disabled={locked}
                onClick={() => setEditing(true)}
              >
                编辑标题与描述 <ArrowUpRight size={12} />
              </button>
            </>
          )}
          {task.labels_json.length > 0 && (
            <div className="tags detail-tags">
              {task.labels_json.map((label) => (
                <span key={label}>{label}</span>
              ))}
            </div>
          )}
          {workflowRun && (
            <section className="detail-section">
              <div className="section-title">
                <GitBranch size={16} />
                <h3>工作流进度</h3>
                <span className={`run-state ${workflowRun.status}`}>
                  {workflowRun.status}
                </span>
              </div>
              <div className="node-progress">
                {workflowRun.node_runs.map((n) => (
                  <div
                    key={n.id}
                    className={`node-progress-step ${n.status}`}
                    title={`${n.node_id}: ${n.status}`}
                  >
                    <span />
                    {n.node_id}
                  </div>
                ))}
              </div>
              {workflowRun.error_message && (
                <div className="inline-error">{workflowRun.error_message}</div>
              )}
              {workflowRun.status === "paused" && (
                <div className="human-gate-banner">
                  <div>
                    <strong>等待你的审批</strong>
                    <p>当前流程已暂停，通过后继续后续步骤。</p>
                  </div>
                  <button
                    className="button primary"
                    disabled={busy}
                    onClick={() => void reviewAction("approve")}
                  >
                    <Check size={14} />
                    通过并继续流程
                  </button>
                </div>
              )}
            </section>
          )}
          <section className="detail-section">
            <div className="section-title">
              <Terminal size={16} />
              <h3>执行轮次</h3>
              <span className="count-badge">{task.runs.length}</span>
            </div>
            {task.runs.length ? (
              task.runs
                .slice()
                .reverse()
                .map((run) => (
                  <RunPanel
                    key={run.id}
                    run={run}
                    notify={notify}
                    onError={onError}
                  />
                ))
            ) : (
              <div className="quiet-empty">
                还没有运行记录。准备好后选择右侧「立即运行」。
              </div>
            )}
          </section>
          <section className="detail-section comments-section">
            <div className="section-title">
              <MessageSquare size={16} />
              <h3>讨论与审核</h3>
              <span className="count-badge">{task.comments.length}</span>
            </div>
            <div className="comment-timeline">
              {task.comments.map((c) => (
                <article className="comment" key={c.id}>
                  <div className={`comment-avatar ${c.author_type}`}>
                    {c.author_type === "user"
                      ? "我"
                      : c.author_name.slice(0, 1)}
                  </div>
                  <div className="comment-body">
                    <header>
                      <strong>{c.author_name}</strong>
                      {c.action !== "comment" && (
                        <span className={`comment-action ${c.action}`}>
                          {c.action === "approve" ? "验收通过" : "返工意见"}
                        </span>
                      )}
                      <time>{date(c.created_at)}</time>
                    </header>
                    <div className="markdown">
                      <Markdown>{c.content}</Markdown>
                    </div>
                  </div>
                </article>
              ))}
              {!task.comments.length && (
                <p className="muted">
                  在这里讨论细节、提交返工意见或记录验收结论。
                </p>
              )}
            </div>
            <textarea
              className="comment-input"
              aria-label="评论或返工意见"
              rows={3}
              placeholder="写下评论、审核结论或具体的返工意见…"
              value={comment}
              onChange={(e) => setComment(e.target.value)}
            />
            <div className="comment-options">
              <label className="check-field">
                <input
                  type="checkbox"
                  checked={resume}
                  onChange={(e) => setResume(e.target.checked)}
                />
                返工时续接原会话
              </label>
              <button
                className="button"
                disabled={busy || !comment.trim()}
                onClick={() => void reviewAction("comment")}
              >
                发布评论
              </button>
            </div>
            <div className="review-actions">
              <button
                className="button rework-button"
                disabled={busy || !comment.trim()}
                onClick={() => void reviewAction("request_rework")}
              >
                <RotateCcw size={14} />
                打回待办
              </button>
              <button
                className="button approve-button"
                disabled={busy || task.status === "in_progress"}
                onClick={() => void reviewAction("approve")}
              >
                <Check size={15} />
                {workflowRun?.status === "paused"
                  ? "通过并继续流程"
                  : "验收通过"}
              </button>
            </div>
          </section>
        </div>
        <aside className="detail-properties">
          <div className="detail-run-actions">
            {task.status === "in_progress" ? (
              <button
                className="button danger"
                onClick={() =>
                  void mutate(`/tasks/${id}/cancel`, "POST", {}, "已停止运行")
                }
              >
                <Square size={14} />
                强停运行
              </button>
            ) : workflowRun?.status === "paused" ? (
              <button
                className="button"
                onClick={() =>
                  void mutate(
                    `/tasks/${id}/cancel`,
                    "POST",
                    {},
                    "已取消暂停的流程",
                  )
                }
              >
                <Square size={14} />
                取消流程
              </button>
            ) : (
              <button
                className="button primary"
                onClick={() =>
                  void mutate(`/tasks/${id}/run`, "POST", {}, "已开始执行")
                }
              >
                <Play size={14} />
                立即运行
              </button>
            )}
            {task.status === "review" && (
              <button
                className="button approve-button"
                disabled={busy}
                onClick={() => void reviewAction("approve")}
              >
                <Check size={14} />
                {workflowRun?.status === "paused"
                  ? "通过并继续流程"
                  : "验收通过"}
              </button>
            )}
          </div>
          <div className="properties-heading">议题属性</div>
          {locked && (
            <div className="property-hint">
              {task.status === "in_progress"
                ? "执行中，停止运行后可编辑属性。"
                : "流程等待审批，可通过或取消。"}
            </div>
          )}
          <fieldset disabled={locked} className="property-fields">
            <Field label="状态">
              <select
                value={task.status}
                onChange={(e) => void patch({ status: e.target.value })}
              >
                {statuses.map(([value, label]) => (
                  <option
                    key={value}
                    value={value}
                    disabled={value === "in_progress"}
                  >
                    {label}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="优先级">
              <select
                value={task.priority}
                onChange={(e) => void patch({ priority: e.target.value })}
              >
                {priorities.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="执行体">
              <select
                value={task.executor}
                onChange={(e) => void patch({ executor: e.target.value })}
              >
                {executors.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="模型">
              <input
                key={`model-${task.model}`}
                defaultValue={task.model ?? ""}
                placeholder="项目默认"
                onBlur={(e) => {
                  if (e.target.value !== (task.model ?? ""))
                    void patch({ model: e.target.value || null });
                }}
              />
            </Field>
            <Field label="推理档位">
              <select
                value={task.effort ?? ""}
                onChange={(e) => void patch({ effort: e.target.value || null })}
              >
                <option value="">默认</option>
                {["low", "medium", "high", "xhigh"].map((v) => (
                  <option key={v}>{v}</option>
                ))}
              </select>
            </Field>
            <Field label="工作流">
              <select
                value={task.workflow_id ?? ""}
                onChange={(e) =>
                  void patch({ workflow_id: e.target.value || null })
                }
              >
                <option value="">单卡直接执行</option>
                {workflows.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Git 分支">
              <input
                key={`branch-${task.git_branch}`}
                defaultValue={task.git_branch ?? ""}
                placeholder="自动创建"
                onBlur={(e) => {
                  if (e.target.value !== (task.git_branch ?? ""))
                    void patch({ git_branch: e.target.value || null });
                }}
              />
            </Field>
            <label className="check-field">
              <input
                type="checkbox"
                checked={task.use_worktree}
                onChange={(e) => void patch({ use_worktree: e.target.checked })}
              />
              使用独立 Worktree
            </label>
            <Field label="截止日期">
              <input
                type="date"
                value={task.due_date ?? ""}
                onChange={(e) =>
                  void patch({ due_date: e.target.value || null })
                }
              />
            </Field>
            <Field label="标签（逗号分隔）">
              <input
                key={`labels-${task.labels_json.join(",")}`}
                defaultValue={task.labels_json.join(", ")}
                onBlur={(e) => {
                  const labels = e.target.value
                    .split(/[,，]/)
                    .map((v) => v.trim())
                    .filter(Boolean);
                  if (
                    JSON.stringify(labels) !== JSON.stringify(task.labels_json)
                  )
                    void patch({ labels_json: labels });
                }}
              />
            </Field>
          </fieldset>
          <section className="relations">
            <div className="properties-heading">
              <Link2 size={13} />
              关联任务
            </div>
            {task.relations.map((rel) => {
              const other = tasks.find(
                (t) =>
                  t.id ===
                  (rel.source_task_id === id
                    ? rel.target_task_id
                    : rel.source_task_id),
              );
              return (
                <div className="relation-item" key={rel.id}>
                  <div>
                    <span>{rel.relation_type}</span>
                    <strong>{other?.code ?? "关联任务"}</strong>
                    <small>{other?.title}</small>
                  </div>
                  <button
                    className="icon-button"
                    aria-label={`移除关联 ${other?.code ?? ""}`}
                    onClick={() =>
                      void mutate(
                        `/tasks/${rel.source_task_id}/relations/${rel.id}`,
                        "DELETE",
                        undefined,
                        "关联已移除",
                      )
                    }
                  >
                    <XIcon />
                  </button>
                </div>
              );
            })}
            <select
              aria-label="关联类型"
              value={relationType}
              onChange={(e) => setRelationType(e.target.value)}
            >
              {["relates_to", "blocks", "blocked_by"].map((v) => (
                <option key={v}>{v}</option>
              ))}
            </select>
            <select
              aria-label="选择关联任务"
              value={relationTarget}
              onChange={(e) => setRelationTarget(e.target.value)}
            >
              <option value="">选择任务…</option>
              {tasks
                .filter((t) => t.id !== id)
                .map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.code} {t.title}
                  </option>
                ))}
            </select>
            <button
              className="text-button"
              disabled={!relationTarget}
              onClick={async () => {
                const result = await mutate(
                  `/tasks/${id}/relations`,
                  "POST",
                  {
                    target_task_id: relationTarget,
                    relation_type: relationType,
                  },
                  "关联已添加",
                );
                if (result) setRelationTarget("");
              }}
            >
              + 添加关联
            </button>
          </section>
          <div className="detail-timestamps">
            <span>创建于 {date(task.created_at)}</span>
            <span>更新于 {date(task.updated_at)}</span>
          </div>
          <button
            className="text-button danger-text"
            disabled={task.status === "in_progress"}
            onClick={async () => {
              if (window.confirm(`删除 ${task.code} 及其运行记录？`)) {
                const result = await mutate(
                  `/tasks/${id}`,
                  "DELETE",
                  undefined,
                  "议题已删除",
                );
                if (result) onClose();
              }
            }}
          >
            <Trash2 size={12} />
            删除议题
          </button>
        </aside>
      </div>
    </Modal>
  );
}
function XIcon() {
  return <span>×</span>;
}
function RunPanel({
  run,
  notify,
  onError,
}: {
  run: TaskRun;
  notify: (s: string) => void;
  onError: (e: unknown) => void;
}) {
  const [open, setOpen] = useState(false),
    [data, setData] = useState<Transcript | null>(null),
    [loading, setLoading] = useState(false);
  async function toggle() {
    setOpen(!open);
    if (!open && !data) {
      setLoading(true);
      try {
        setData(await api<Transcript>(`/runs/${run.id}/transcript`));
      } catch (e) {
        onError(e);
      } finally {
        setLoading(false);
      }
    }
  }
  return (
    <article className="run-card">
      <header>
        <strong>第 {run.run_number} 轮</strong>
        <ExecutorBadge executor={run.executor} />
        {run.trigger_reason === "delegated_coding" && (
          <span className="run-state">委派编码</span>
        )}
        {run.trigger_reason === "progress_followup" && (
          <span className="run-state">进度跟进</span>
        )}
        <span className={`run-state ${run.status}`}>{run.status}</span>
        <small>
          <Clock size={11} />
          {duration(run.started_at, run.finished_at)}
        </small>
      </header>
      {run.summary && (
        <div className="markdown run-summary">
          <Markdown>{run.summary}</Markdown>
        </div>
      )}
      {run.error_message && (
        <pre className="inline-error">{run.error_message}</pre>
      )}
      <div className="session-line">
        <code title={run.session_id ?? ""}>
          {run.session_id ?? "等待会话 ID…"}
        </code>
        <time>{date(run.started_at)}</time>
      </div>
      <div className="run-links">
        <button className="text-button" onClick={() => void toggle()}>
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          查看对话
        </button>
        {run.session_id && (
          <button
            className="text-button"
            onClick={() =>
              void copy(
                data?.resumeCommand ??
                  `${run.executor === "codex" ? "codex exec resume" : "agy -r"} '${run.session_id?.replace(/'/g, "'\\''")}'`,
                notify,
              )
            }
          >
            <Copy size={12} />
            复制续聊命令
          </button>
        )}
      </div>
      {open && (
        <div className="transcript">
          {loading ? (
            <LoaderCircle className="spin" size={18} />
          ) : data?.messages.length ? (
            data.messages.map((m, i) => (
              <div key={i} className={`transcript-message ${m.role}`}>
                <header>
                  <strong>{m.role}</strong>
                  {m.timestamp && <small>{date(m.timestamp)}</small>}
                </header>
                {m.text && (
                  <div className="markdown">
                    <Markdown>{m.text}</Markdown>
                  </div>
                )}
                {m.toolCalls.length > 0 && (
                  <details>
                    <summary>工具调用 · {m.toolCalls.length}</summary>
                    <pre>{JSON.stringify(m.toolCalls, null, 2)}</pre>
                  </details>
                )}
              </div>
            ))
          ) : (
            <p className="muted">
              暂未找到可读会话记录，运行日志完成后可重试。
            </p>
          )}
          <button
            className="text-button"
            onClick={async () => {
              setLoading(true);
              try {
                setData(await api<Transcript>(`/runs/${run.id}/transcript`));
              } catch (e) {
                onError(e);
              } finally {
                setLoading(false);
              }
            }}
          >
            重新读取记录
          </button>
        </div>
      )}
    </article>
  );
}
