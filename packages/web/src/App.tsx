import { planMove } from "./board";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  LayoutGrid,
  GitBranch,
  Inbox,
  Plus,
  Search,
  ChevronDown,
  ChevronRight,
  Settings as SettingsIcon,
  Sun,
  Moon,
  Menu,
  Pause,
  Play,
  RotateCcw,
  Command,
  ArrowUpRight,
  SlidersHorizontal,
  Activity,
  X,
  RefreshCw,
} from "lucide-react";
import type {
  Project,
  Task,
  Workflow,
  DispatcherStatus,
} from "@agy-taskboard/shared";
import { api, withSidecarToken, statuses, executors, type Intake } from "./api";
import { ExecutorBadge, StatusDot, Empty, Loading } from "./ui";
import { TaskForm, ProjectForm, Settings, type Mutate } from "./forms";
import { TaskDetailView } from "./TaskDetail";
import { WorkflowView } from "./Workflow";
import { IntakeView } from "./Intake";
type View = "board" | "workflow" | "intake";
const navigation = [
  { id: "board" as const, label: "议题看板", en: "Issues", icon: LayoutGrid },
  {
    id: "workflow" as const,
    label: "流程看板",
    en: "Workflows",
    icon: GitBranch,
  },
  { id: "intake" as const, label: "静默采集", en: "Intake", icon: Inbox },
];
export function App() {
  const [projects, setProjects] = useState<Project[]>([]),
    [tasks, setTasks] = useState<Task[]>([]),
    [workflows, setWorkflows] = useState<Workflow[]>([]),
    [intakes, setIntakes] = useState<Intake[]>([]),
    [dispatcher, setDispatcher] = useState<DispatcherStatus | null>(null);
  const [projectId, setProjectId] = useState(
      localStorage.getItem("agy-project") ?? "",
    ),
    [view, setView] = useState<View>("board"),
    [query, setQuery] = useState(""),
    [executor, setExecutor] = useState(""),
    [theme, setTheme] = useState(localStorage.getItem("agy-theme") ?? "light"),
    [sidebar, setSidebar] = useState(false),
    [loading, setLoading] = useState(true),
    [failed, setFailed] = useState(false),
    [connected, setConnected] = useState(false),
    [revision, setRevision] = useState(0),
    [now, setNow] = useState(Date.now());
  const [taskId, setTaskId] = useState<string | null>(null),
    [newTask, setNewTask] = useState<string | null>(null),
    [newProject, setNewProject] = useState(false),
    [settings, setSettings] = useState(false),
    [toast, setToast] = useState<{ text: string; error: boolean } | null>(null),
    [drag, setDrag] = useState<string | null>(null);
  const version = useRef(0),
    toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const notify = useCallback((text: string, error = false) => {
    setToast({ text, error });
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 5000);
  }, []);
  const onError = useCallback(
    (e: unknown) => notify(e instanceof Error ? e.message : String(e), true),
    [notify],
  );
  const refresh = useCallback(async () => {
    const n = ++version.current;
    try {
      const [p, t, w, i, d] = await Promise.all([
        api<Project[]>("/projects"),
        api<Task[]>("/tasks"),
        api<Workflow[]>("/workflows"),
        api<Intake[]>("/intakes"),
        api<DispatcherStatus>("/dispatcher/status"),
      ]);
      if (n !== version.current) return;
      setProjects(p);
      setTasks(t);
      setWorkflows(w);
      setIntakes(i);
      setDispatcher(d);
      setFailed(false);
      setRevision((v) => v + 1);
    } catch (e) {
      setFailed(true);
      onError(e);
    } finally {
      setLoading(false);
    }
  }, [onError]);
  useEffect(() => {
    void refresh();
    const sse = new EventSource(withSidecarToken("/api/events"));
    let timer: ReturnType<typeof setTimeout>;
    const update = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void refresh(), 160);
    };
    sse.onopen = () => {
      setConnected(true);
      update();
    };
    sse.onerror = () => setConnected(false);
    for (const name of [
      "task.updated",
      "run.started",
      "run.finished",
      "workflow.node.updated",
      "dispatcher.status",
      "intake.ingested",
    ])
      sse.addEventListener(name, update);
    const clock = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      sse.close();
      clearTimeout(timer);
      clearInterval(clock);
      clearTimeout(toastTimer.current);
    };
  }, [refresh]);
  useEffect(() => {
    if (projects.length && !projects.some((p) => p.id === projectId))
      setProjectId(projects[0].id);
  }, [projects, projectId]);
  useEffect(() => {
    localStorage.setItem("agy-project", projectId);
  }, [projectId]);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("agy-theme", theme);
  }, [theme]);
  const mutate: Mutate = async (path, method = "POST", body, message) => {
    try {
      const result = await api(path, method, body);
      await refresh();
      if (message) notify(message);
      return result;
    } catch (e) {
      onError(e);
      return null;
    }
  };
  const project = projects.find((p) => p.id === projectId);
  const projectTasks = tasks.filter((t) => t.project_id === projectId),
    visibleTasks = projectTasks.filter(
      (t) =>
        (!executor || t.executor === executor) &&
        (!query ||
          `${t.code} ${t.title} ${t.description} ${t.labels_json.join(" ")}`
            .toLowerCase()
            .includes(query.toLowerCase())),
    );
  const projectWorkflows = workflows.filter(
    (w) => !w.project_id || w.project_id === projectId,
  );
  const openView = (id: View) => {
    setView(id);
    setSidebar(false);
  };
  async function move(id: string, status: string, before?: Task) {
    const task = tasks.find((t) => t.id === id);
    if (!task) return;
    setDrag(null);
    if (status === "in_progress" && task.status !== "in_progress") {
      await mutate(`/tasks/${id}/run`, "POST", {}, "已开始执行");
      return;
    }
    if (task.status === "in_progress" && status !== "in_progress") {
      notify("请先打开议题并停止运行，再调整状态。", true);
      return;
    }
    try {
      const changes = planMove(
        projectTasks,
        id,
        status as Task["status"],
        before?.id,
      );
      await Promise.all(
        changes.map((change) =>
          api(`/tasks/${change.id}`, "PATCH", change.patch),
        ),
      );
      await refresh();
    } catch (e) {
      onError(e);
      await refresh();
    }
  }

  return (
    <div className="app-shell">
      <div
        className={`sidebar-veil ${sidebar ? "visible" : ""}`}
        onClick={() => setSidebar(false)}
      />
      <aside className={`sidebar ${sidebar ? "open" : ""}`}>
        <div className="brand">
          <div className="brand-mark">
            <Command size={20} />
          </div>
          <div>
            <strong>AGY Taskboard</strong>
            <small>个人 AI 工作空间</small>
          </div>
          <button
            className="icon-button sidebar-close"
            onClick={() => setSidebar(false)}
            aria-label="收起导航"
          >
            <X size={16} />
          </button>
        </div>
        <div className="workspace-select">
          <div className="workspace-avatar">
            {project?.key.slice(0, 1) ?? "L"}
          </div>
          <select
            aria-label="当前项目"
            value={projectId}
            onChange={(e) => {
              setProjectId(e.target.value);
              setSidebar(false);
            }}
          >
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <ChevronDown size={13} />
        </div>
        <div className="nav-caption">
          工作空间
          <button
            className="icon-button"
            title="新建项目"
            aria-label="新建项目"
            onClick={() => setNewProject(true)}
          >
            <Plus size={13} />
          </button>
        </div>
        <nav>
          {navigation.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              className={`nav-item ${view === id ? "active" : ""}`}
              onClick={() => openView(id)}
            >
              <Icon size={16} />
              <span>{label}</span>
              {id === "board" && <small>{projectTasks.length}</small>}
              {id === "workflow" && <small>{projectWorkflows.length}</small>}
            </button>
          ))}
        </nav>
        <div className="nav-caption projects-caption">项目</div>
        <div className="project-list">
          {projects.map((p) => (
            <button
              key={p.id}
              className={`project-link ${projectId === p.id ? "selected" : ""}`}
              onClick={() => {
                setProjectId(p.id);
                setSidebar(false);
              }}
            >
              <span className="project-dot" />
              {p.name}
              <span className="project-key">{p.key}</span>
            </button>
          ))}
          <button
            className="project-link add-project"
            onClick={() => setNewProject(true)}
          >
            <Plus size={14} />
            创建新项目
          </button>
        </div>
        <div className="sidebar-bottom">
          <div className="dispatcher-box">
            <div className="dispatcher-heading">
              <span>
                <Activity size={14} />
                自动巡检
              </span>
              <button
                className={`toggle ${dispatcher?.enabled ? "on" : ""}`}
                aria-label={dispatcher?.enabled ? "暂停巡检" : "启动巡检"}
                aria-pressed={dispatcher?.enabled ?? false}
                onClick={() =>
                  void mutate(
                    `/dispatcher/${dispatcher?.enabled ? "pause" : "resume"}`,
                  )
                }
              >
                <span />
              </button>
            </div>
            {executors.map(([id, label]) => {
              const cd = dispatcher?.cooldowns[id];
              const seconds = Math.max(
                0,
                Math.ceil(((cd?.until ?? 0) - now) / 1000),
              );
              return (
                <div className="executor-health" key={id}>
                  <span className={`health-dot ${seconds ? "cooling" : id}`} />
                  <span>{label}</span>
                  <small>
                    {seconds
                      ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`
                      : "就绪"}
                  </small>
                  {seconds > 0 && (
                    <button
                      className="icon-button"
                      aria-label={`清除 ${label} 冷却`}
                      onClick={() =>
                        void mutate("/dispatcher/clear-cooldown", "POST", {
                          executor: id,
                        })
                      }
                    >
                      <RotateCcw size={11} />
                    </button>
                  )}
                </div>
              );
            })}
            <div className="dispatcher-foot">
              {dispatcher?.active.length ?? 0} /{" "}
              {dispatcher?.max_concurrency ?? "—"} 正在执行{" "}
              <span className={connected ? "connection live" : "connection"}>
                {connected ? "实时连接" : "正在重连"}
              </span>
            </div>
          </div>
          <button className="settings-link" onClick={() => setSettings(true)}>
            <SettingsIcon size={16} />
            工作台设置<span>⌘ ,</span>
          </button>
          <div className="profile">
            <div className="profile-avatar">我</div>
            <div>
              <strong>本地工作空间</strong>
              <small>Antigravity + Codex</small>
            </div>
            <span className="online-indicator" />
          </div>
        </div>
      </aside>
      <main className="main-shell">
        <header className="topbar">
          <button
            className="icon-button mobile-menu"
            aria-label="展开导航"
            onClick={() => setSidebar(true)}
          >
            <Menu size={19} />
          </button>
          <div className="breadcrumbs">
            <span className="project-icon">
              {project?.key.slice(0, 1) ?? "L"}
            </span>
            <span>{project?.name ?? "工作空间"}</span>
            <ChevronRight size={13} />
            <strong>{navigation.find((n) => n.id === view)?.label}</strong>
          </div>
          <div className="topbar-actions">
            <span className="live-indicator">
              <i className={connected ? "live" : ""} />
              {connected ? "实时同步" : "重连中"}
            </span>
            <button
              className="icon-button"
              title="刷新数据"
              aria-label="刷新数据"
              onClick={() => void refresh()}
            >
              <RefreshCw size={15} />
            </button>
            <button
              className="icon-button theme-button"
              aria-label={theme === "light" ? "切换深色模式" : "切换浅色模式"}
              onClick={() => setTheme(theme === "light" ? "dark" : "light")}
            >
              {theme === "light" ? <Moon size={17} /> : <Sun size={17} />}
            </button>
          </div>
        </header>
        <div className="page-heading">
          <div>
            <div className="eyebrow">{project?.key ?? "LOCAL"} WORKSPACE</div>
            <h1>
              {navigation.find((n) => n.id === view)?.label}
              <span className="heading-badge">
                {view === "board"
                  ? projectTasks.length
                  : view === "workflow"
                    ? projectWorkflows.length
                    : intakes.filter((s) => s.project_id === projectId).length}
              </span>
            </h1>
            <p>
              {view === "board"
                ? "把想法变成交付，让 AI 各司其职。"
                : view === "workflow"
                  ? "连接步骤、分支与审核，编排你的 AI 工作流。"
                  : "安静收集每一个值得推进的想法。"}
            </p>
          </div>
          <button
            className="button primary new-issue"
            disabled={!project}
            onClick={() => setNewTask("backlog")}
          >
            <Plus size={15} />
            新建议题
          </button>
        </div>
        <div className="view-toolbar">
          <div className="view-tabs" role="tablist" aria-label="主视图">
            {navigation.map(({ id, label, icon: Icon }) => (
              <button
                role="tab"
                aria-selected={view === id}
                className={view === id ? "active" : ""}
                key={id}
                onClick={() => openView(id)}
              >
                <Icon size={14} />
                {label}
              </button>
            ))}
          </div>
          {view === "board" && (
            <div className="filters">
              <label className="search-field">
                <Search size={14} />
                <input
                  aria-label="搜索议题"
                  placeholder="搜索议题…"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
                {query && (
                  <button
                    className="icon-button"
                    aria-label="清除搜索"
                    onClick={() => setQuery("")}
                  >
                    <X size={11} />
                  </button>
                )}
              </label>
              <label className="filter-select">
                <SlidersHorizontal size={13} />
                <select
                  aria-label="按执行体筛选"
                  value={executor}
                  onChange={(e) => setExecutor(e.target.value)}
                >
                  <option value="">全部执行体</option>
                  {executors.map(([id, label]) => (
                    <option key={id} value={id}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}
        </div>
        {loading ? (
          <Loading />
        ) : failed ? (
          <Empty
            title="暂时无法连接工作台"
            description="服务连接失败，已保留当前页面。请确认服务正常后重试。"
            action={
              <button className="button primary" onClick={() => void refresh()}>
                重新连接
              </button>
            }
          />
        ) : view === "board" ? (
          <>
            <div className="board-summary">
              <span>
                <span className="mini-dot" /> {visibleTasks.length} 个议题
              </span>
              <span>
                按状态分组 <span className="divider-dot">·</span> 拖拽排序
              </span>
              <span className="board-executor-legend">
                <i className="legend-agy" />
                Antigravity
                <i className="legend-codex" />
                Codex
              </span>
            </div>
            {!projectTasks.length && (
              <div className="welcome-banner">
                <div>
                  <strong>从一个小任务开始</strong>
                  <p>创建议题，选择执行体；准备好后移入待办。</p>
                </div>
                <button
                  className="button"
                  onClick={() =>
                    project &&
                    void mutate(
                      "/tasks",
                      "POST",
                      {
                        project_id: project.id,
                        title: "探索我的 AI 工作空间",
                        description:
                          "熟悉看板、执行体选择与审核流程。确认后再将此任务移入待办。",
                        executor: project.default_executor,
                        status: "backlog",
                        labels_json: ["初次体验"],
                      },
                      "演示任务已创建",
                    )
                  }
                >
                  创建演示议题 <ArrowUpRight size={13} />
                </button>
              </div>
            )}
            <div className="board">
              {statuses.map(([status, label]) => {
                const cards = visibleTasks
                  .filter((t) => t.status === status)
                  .sort((a, b) => a.position - b.position);
                return (
                  <section
                    className={`board-column ${drag ? "drag-ready" : ""}`}
                    key={status}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={(e) => {
                      e.preventDefault();
                      void move(e.dataTransfer.getData("text/plain"), status);
                    }}
                  >
                    <header className="column-heading">
                      <StatusDot status={status} />
                      <h2>{label}</h2>
                      <span>{cards.length}</span>
                      <button
                        className="icon-button"
                        aria-label={`在${label}新建议题`}
                        onClick={() => setNewTask(status)}
                      >
                        <Plus size={14} />
                      </button>
                    </header>
                    <div className="column-content">
                      {cards.map((task) => (
                        <article
                          key={task.id}
                          className={`task-card ${drag === task.id ? "dragging" : ""}`}
                          draggable
                          onDragStart={(e) => {
                            e.dataTransfer.setData("text/plain", task.id);
                            e.dataTransfer.effectAllowed = "move";
                            setDrag(task.id);
                          }}
                          onDragEnd={() => setDrag(null)}
                          onDragOver={(e) => e.preventDefault()}
                          onDrop={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            void move(
                              e.dataTransfer.getData("text/plain"),
                              status,
                              task,
                            );
                          }}
                        >
                          <button
                            className="card-open"
                            onClick={() => setTaskId(task.id)}
                            aria-label={`打开 ${task.code} ${task.title}`}
                          >
                            <div className="card-meta">
                              <span className="issue-code">{task.code}</span>
                              <ExecutorBadge executor={task.executor} />
                            </div>
                            <h3>{task.title}</h3>
                            {task.labels_json.length > 0 && (
                              <div className="tags">
                                {task.labels_json.slice(0, 3).map((tag) => (
                                  <span key={tag}>{tag}</span>
                                ))}
                              </div>
                            )}
                            <div className="card-footer">
                              <span
                                className={`priority ${task.priority}`}
                                title={task.priority}
                              >
                                <i />
                                <i />
                                <i />
                              </span>
                              {task.workflow_id && (
                                <span className="workflow-mini">
                                  <GitBranch size={11} />
                                  流程
                                </span>
                              )}
                              {task.status === "in_progress" ? (
                                <span className="running-label">
                                  <i />
                                  执行中
                                </span>
                              ) : (
                                <span className="card-date">
                                  {new Date(task.updated_at).toLocaleDateString(
                                    "zh-CN",
                                    { month: "2-digit", day: "2-digit" },
                                  )}
                                </span>
                              )}
                            </div>
                          </button>
                        </article>
                      ))}
                      {!cards.length && (
                        <button
                          className="column-empty"
                          onClick={() => setNewTask(status)}
                        >
                          <Plus size={14} />
                          添加议题
                        </button>
                      )}
                    </div>
                  </section>
                );
              })}
            </div>
          </>
        ) : view === "workflow" ? (
          <WorkflowView
            workflows={projectWorkflows}
            projectId={projectId}
            tasks={projectTasks}
            mutate={mutate}
            revision={revision}
            onError={onError}
          />
        ) : (
          <IntakeView
            sources={intakes.filter((s) => s.project_id === projectId)}
            projectId={projectId}
            mutate={mutate}
            notify={notify}
          />
        )}
        <footer className="workspace-footer">
          <span>
            AGY TASKBOARD <span>双执行体协作工作台</span>
          </span>
          <span>
            专注交付，保持心流 <span className="footer-dot" />
          </span>
        </footer>
      </main>
      {newTask !== null && project && (
        <TaskForm
          project={project}
          workflows={projectWorkflows}
          status={newTask}
          mutate={mutate}
          onClose={() => setNewTask(null)}
        />
      )}
      {newProject && (
        <ProjectForm
          workspace={project?.workspace_path ?? "/path/to/workspace"}
          mutate={mutate}
          onCreated={setProjectId}
          onClose={() => setNewProject(false)}
        />
      )}
      {settings && (
        <Settings
          mutate={mutate}
          onError={onError}
          onClose={() => setSettings(false)}
        />
      )}
      {taskId && (
        <TaskDetailView
          id={taskId}
          tasks={tasks}
          workflows={projectWorkflows}
          mutate={mutate}
          revision={revision}
          notify={notify}
          onError={onError}
          onClose={() => setTaskId(null)}
        />
      )}
      {toast && (
        <div
          className={`toast ${toast.error ? "error" : ""}`}
          role={toast.error ? "alert" : "status"}
        >
          <span>{toast.error ? "!" : "✓"}</span>
          {toast.text}
          <button
            className="icon-button"
            aria-label="关闭提示"
            onClick={() => setToast(null)}
          >
            <X size={13} />
          </button>
        </div>
      )}
    </div>
  );
}
