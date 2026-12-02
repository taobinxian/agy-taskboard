import { useState } from "react";
import {
  Plus,
  Webhook,
  Github,
  FolderOpen,
  Copy,
  Play,
  Pencil,
  Trash2,
  ShieldCheck,
  Inbox,
  ChevronDown,
  ChevronRight,
  Clock,
} from "lucide-react";
import { executors, date, type Intake } from "./api";
import { Modal, Field, Submit, Empty, ExecutorBadge, copy } from "./ui";
import type { Mutate } from "./forms";
const types = {
  webhook: { name: "Webhook", icon: Webhook, description: "接收外部系统推送" },
  github_issues: {
    name: "GitHub Issues",
    icon: Github,
    description: "同步仓库中的开放议题",
  },
  local_markdown_dir: {
    name: "本地 Markdown",
    icon: FolderOpen,
    description: "收集本地收件箱文档",
  },
};
export function IntakeView({
  sources,
  projectId,
  mutate,
  notify,
}: {
  sources: Intake[];
  projectId: string;
  mutate: Mutate;
  notify: (s: string, error?: boolean) => void;
}) {
  const [editing, setEditing] = useState<Intake | null | undefined>(undefined),
    [expanded, setExpanded] = useState<string | null>(null),
    [triggering, setTriggering] = useState<string | null>(null);
  const ingested = sources.flatMap((s) =>
    s.logs.filter((l) => l.status === "ingested"),
  ).length;
  return (
    <div className="intake-page">
      <div className="intake-policy">
        <div className="policy-icon">
          <ShieldCheck size={21} />
        </div>
        <div>
          <strong>先收集，再决定</strong>
          <p>
            所有采集条目强制先进入「积压事项 (backlog)」，经你筛选后才会交给 AI
            执行。
          </p>
        </div>
        <span className="policy-badge">人工把关</span>
      </div>
      <div className="intake-overview">
        <div>
          <span>采集源</span>
          <strong>
            {sources.length}
            <small> 个</small>
          </strong>
        </div>
        <div>
          <span>已启用</span>
          <strong>
            {sources.filter((s) => s.enabled).length}
            <small> 个</small>
          </strong>
        </div>
        <div>
          <span>近期收录</span>
          <strong>
            {ingested}
            <small> 条</small>
          </strong>
        </div>
        <button className="button primary" onClick={() => setEditing(null)}>
          <Plus size={14} />
          新建采集源
        </button>
      </div>
      <div className="list-heading">
        <h3>我的采集源</h3>
        <span>Webhook · GitHub · 本地收件箱</span>
      </div>
      {!sources.length ? (
        <Empty
          title="让灵感自动进入收件箱"
          description="连接 Webhook、GitHub Issues 或本地 Markdown 目录，让待办线索有处可寻。"
          action={
            <button className="button" onClick={() => setEditing(null)}>
              <Plus size={14} />
              添加第一个采集源
            </button>
          }
        />
      ) : (
        <div className="intake-list">
          {sources.map((source) => {
            const config = types[source.type],
              Icon = config.icon;
            return (
              <article className="intake-card" key={source.id}>
                <div className="intake-source-row">
                  <div className={`source-icon ${source.type}`}>
                    <Icon size={22} />
                  </div>
                  <div className="source-main">
                    <div>
                      <h3>{source.name}</h3>
                      <span
                        className={`source-state ${source.enabled ? "enabled" : ""}`}
                      >
                        {source.enabled ? "已启用" : "已暂停"}
                      </span>
                    </div>
                    <p>
                      {config.name} <span>·</span>{" "}
                      {source.type === "github_issues"
                        ? source.config_json.repo
                        : source.type === "local_markdown_dir"
                          ? source.config_json.directory
                          : "通过安全推送接收新议题"}
                    </p>
                  </div>
                  <ExecutorBadge executor={source.default_executor} />
                  <div className="source-actions">
                    <button
                      className={`toggle ${source.enabled ? "on" : ""}`}
                      aria-label={`${source.enabled ? "停用" : "启用"} ${source.name}`}
                      aria-pressed={source.enabled}
                      onClick={() =>
                        void mutate(`/intakes/${source.id}`, "PATCH", {
                          enabled: !source.enabled,
                        })
                      }
                    >
                      <span />
                    </button>
                    <button
                      className="icon-button"
                      aria-label={`编辑 ${source.name}`}
                      onClick={() => setEditing(source)}
                    >
                      <Pencil size={15} />
                    </button>
                    <button
                      className="icon-button danger-text"
                      aria-label={`删除 ${source.name}`}
                      onClick={() => {
                        if (window.confirm(`删除采集源“${source.name}”？`))
                          void mutate(
                            `/intakes/${source.id}`,
                            "DELETE",
                            undefined,
                            "采集源已删除",
                          );
                      }}
                    >
                      <Trash2 size={15} />
                    </button>
                  </div>
                </div>
                <div className="source-info">
                  <span>
                    <Clock size={12} />
                    最近采集：{date(source.last_run_at)}
                  </span>
                  <span>
                    默认进入 <strong>积压事项</strong>
                  </span>
                  <div className="source-info-actions">
                    {source.type === "webhook" ? (
                      <button
                        className="text-button"
                        onClick={() =>
                          void copy(
                            `${location.origin}/api/webhooks/intake/${source.id}`,
                            notify,
                          )
                        }
                      >
                        <Copy size={12} />
                        复制 Webhook URL
                      </button>
                    ) : (
                      <button
                        className="text-button"
                        disabled={!source.enabled || triggering === source.id}
                        onClick={async () => {
                          setTriggering(source.id);
                          await mutate(
                            `/intakes/${source.id}/trigger`,
                            "POST",
                            {},
                            "采集完成",
                          );
                          setTriggering(null);
                        }}
                      >
                        <Play size={12} />
                        {triggering === source.id ? "采集中…" : "立即采集"}
                      </button>
                    )}
                    <button
                      className="text-button muted"
                      onClick={() =>
                        setExpanded(expanded === source.id ? null : source.id)
                      }
                    >
                      {expanded === source.id ? (
                        <ChevronDown size={12} />
                      ) : (
                        <ChevronRight size={12} />
                      )}
                      最近记录 ({source.logs.length})
                    </button>
                  </div>
                </div>
                {expanded === source.id && (
                  <div className="intake-log">
                    {source.logs.length ? (
                      source.logs
                        .slice()
                        .reverse()
                        .map((log) => (
                          <div className="intake-log-row" key={log.id}>
                            <span className={`log-state ${log.status}`}>
                              {log.status === "ingested"
                                ? "已收录"
                                : log.status === "duplicate"
                                  ? "已去重"
                                  : "失败"}
                            </span>
                            <span
                              title={log.source_ref ?? log.error_message ?? ""}
                            >
                              {log.error_message ?? log.source_ref ?? "—"}
                            </span>
                            <time>{date(log.created_at)}</time>
                          </div>
                        ))
                    ) : (
                      <p>
                        尚无采集记录。推送内容或点击立即采集后将显示在这里。
                      </p>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
      {editing !== undefined && (
        <SourceForm
          source={editing}
          projectId={projectId}
          mutate={mutate}
          onClose={() => setEditing(undefined)}
        />
      )}
    </div>
  );
}
function SourceForm({
  source,
  projectId,
  mutate,
  onClose,
}: {
  source: Intake | null;
  projectId: string;
  mutate: Mutate;
  onClose: () => void;
}) {
  const [type, setType] = useState<Intake["type"]>(source?.type ?? "webhook"),
    [busy, setBusy] = useState(false);
  return (
    <Modal title={source ? "编辑采集源" : "新建采集源"} onClose={onClose}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          const token = String(f.get("token") ?? "");
          const config_json = {
            ...(token ? { token } : {}),
            ...(type === "github_issues" ? { repo: f.get("repo") } : {}),
            ...(type === "local_markdown_dir"
              ? { directory: f.get("directory") }
              : {}),
            ...(type !== "webhook"
              ? { interval_sec: Number(f.get("interval_sec")) }
              : {}),
          };
          setBusy(true);
          const result = await mutate(
            source ? `/intakes/${source.id}` : "/intakes",
            source ? "PATCH" : "POST",
            {
              project_id: projectId,
              name: f.get("name"),
              type,
              enabled: f.has("enabled"),
              default_executor: f.get("default_executor"),
              config_json,
              target_status: "backlog",
            },
            "采集源已保存",
          );
          setBusy(false);
          if (result) onClose();
        }}
      >
        <div className="form-body">
          <div className="intake-type-picker">
            {Object.entries(types).map(([id, config]) => {
              const Icon = config.icon;
              return (
                <button
                  className={type === id ? "active" : ""}
                  type="button"
                  key={id}
                  onClick={() => setType(id as Intake["type"])}
                >
                  <Icon size={20} />
                  <span>{config.name}</span>
                </button>
              );
            })}
          </div>
          <Field label="采集源名称">
            <input
              name="name"
              required
              defaultValue={source?.name ?? ""}
              placeholder="例如：产品灵感收件箱"
            />
          </Field>
          {type === "github_issues" && (
            <Field
              label="GitHub 仓库"
              hint="格式为 owner/repository，不含 URL。"
            >
              <input
                name="repo"
                required
                pattern="[\w.-]+/[\w.-]+"
                defaultValue={source?.config_json.repo ?? ""}
                placeholder="owner/repository"
              />
            </Field>
          )}
          {type === "local_markdown_dir" && (
            <Field
              label="Markdown 目录绝对路径"
              hint="收集目录直接子级的 .md 文件，以文件路径去重。"
            >
              <input
                name="directory"
                required
                defaultValue={source?.config_json.directory ?? ""}
                placeholder="/Users/…/inbox"
              />
            </Field>
          )}
          {type !== "local_markdown_dir" && (
            <Field
              label={
                type === "webhook"
                  ? "Webhook 校验 Token（可选）"
                  : "GitHub Token（可选）"
              }
              hint={
                type === "webhook"
                  ? "配置后推送请求需包含 x-intake-token。"
                  : "公开仓库可留空；私有仓库需要读取权限。"
              }
            >
              <input
                name="token"
                type="password"
                autoComplete="off"
                defaultValue={source?.config_json.token ?? ""}
              />
            </Field>
          )}
          {type !== "webhook" && (
            <Field label="采集间隔（秒）">
              <input
                type="number"
                name="interval_sec"
                min="1"
                required
                defaultValue={source?.config_json.interval_sec ?? 60}
              />
            </Field>
          )}
          <Field label="默认执行体">
            <select
              name="default_executor"
              defaultValue={source?.default_executor ?? "antigravity"}
            >
              {executors.map(([id, label]) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </select>
          </Field>
          <label className="check-field">
            <input
              name="enabled"
              type="checkbox"
              defaultChecked={source?.enabled ?? true}
            />
            启用此采集源
          </label>
          <div className="inline-note">
            <ShieldCheck size={14} />
            所有采集结果强制进入积压事项。
          </div>
        </div>
        <footer className="modal-footer">
          <button className="button" type="button" onClick={onClose}>
            取消
          </button>
          <Submit busy={busy}>保存采集源</Submit>
        </footer>
      </form>
    </Modal>
  );
}
