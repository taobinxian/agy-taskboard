import { useEffect, useRef, useState } from "react";
import {
  Plus,
  GitBranch,
  Bot,
  ShieldCheck,
  Workflow as WorkflowIcon,
  Terminal,
  Hand,
  Send,
  Merge,
  Trash2,
  X,
  ChevronDown,
  Check,
  LoaderCircle,
  ZoomIn,
  ZoomOut,
  ArrowDown,
  Save,
} from "lucide-react";
import {
  GraphSchema,
  type Graph,
  type Workflow,
  type WorkflowNode,
  type Task,
} from "@agy-taskboard/shared";
import {
  api,
  executors,
  date,
  type TaskDetail,
  type WorkflowDetail,
} from "./api";
import { insertNode, layout, makeNode, nodeTypes, nodeNames } from "./graph";
import { Modal, Field, ExecutorBadge, Empty, Submit, ModelSelect } from "./ui";
import type { Mutate } from "./forms";
const icons = {
  agent: Bot,
  review: ShieldCheck,
  condition: GitBranch,
  merge: Merge,
  shell: Terminal,
  human_gate: Hand,
  notify: Send,
};
export function WorkflowView({
  workflows,
  projectId,
  tasks,
  mutate,
  revision,
  onError,
}: {
  workflows: Workflow[];
  projectId: string;
  tasks: Task[];
  mutate: Mutate;
  revision: number;
  onError: (e: unknown) => void;
}) {
  const [selectedId, setSelectedId] = useState(workflows[0]?.id ?? ""),
    [loadedId, setLoadedId] = useState(""),
    [graph, setGraph] = useState<Graph>({ nodes: [], edges: [] }),
    [name, setName] = useState(""),
    [selectedNode, setSelectedNode] = useState<string | null>(null),
    [saveStatus, setSaveStatus] = useState("已自动保存"),
    [validation, setValidation] = useState(""),
    [newFlow, setNewFlow] = useState(false),
    [adding, setAdding] = useState(false),
    [insertAt, setInsertAt] = useState<number | undefined>(undefined),
    [zoom, setZoom] = useState(1),
    [runs, setRuns] = useState<WorkflowDetail[]>([]),
    [runId, setRunId] = useState("latest"),
    [newSource, setNewSource] = useState(""),
    [newTarget, setNewTarget] = useState(""),
    [branch, setBranch] = useState("true");
  const lastSaved = useRef(""),
    queue = useRef(Promise.resolve()),
    mutateRef = useRef(mutate);
  const draftRef = useRef<{
    id: string;
    serialized: string;
    payload: { name: string; graph_json: Graph };
  } | null>(null);
  mutateRef.current = mutate;
  function flushDraft() {
    const draft = draftRef.current;
    if (!draft || draft.serialized === lastSaved.current) return queue.current;
    queue.current = queue.current.then(async () => {
      const result = await mutateRef.current(
        `/workflows/${draft.id}`,
        "PATCH",
        draft.payload,
      );
      if (draftRef.current === draft) {
        if (result) {
          lastSaved.current = draft.serialized;
          setSaveStatus("已自动保存");
        } else setSaveStatus("保存失败，请重试");
      }
    });
    return queue.current;
  }
  useEffect(
    () => () => {
      void flushDraft();
    },
    [],
  );
  const canvasRef = useRef<HTMLDivElement>(null);
  const workflow = workflows.find((w) => w.id === selectedId);
  const active = graph.nodes.find((n) => n.id === selectedNode);
  const preview =
    runId === "latest" ? runs[0] : runs.find((r) => r.id === runId);
  const geometry = layout(graph);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const center = () => {
      canvas.scrollLeft = Math.max(
        0,
        (geometry.width * zoom - canvas.clientWidth) / 2,
      );
    };
    center();
    const observer = new ResizeObserver(center);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [geometry.width, zoom, selectedId]);
  useEffect(() => {
    if (!workflows.some((w) => w.id === selectedId))
      setSelectedId(workflows[0]?.id ?? "");
  }, [workflows, selectedId]);
  useEffect(() => {
    if (!workflow) {
      setGraph({ nodes: [], edges: [] });
      return;
    }
    draftRef.current = null;
    setRunId("latest");
    setGraph(structuredClone(workflow.graph_json));
    setName(workflow.name);
    setLoadedId(workflow.id);
    lastSaved.current = JSON.stringify({
      name: workflow.name,
      graph_json: workflow.graph_json,
    });
    setSaveStatus("已自动保存");
    setSelectedNode(null);
    setValidation("");
  }, [workflow?.id]);
  useEffect(() => {
    if (!workflow || loadedId !== selectedId) return;
    const serialized = JSON.stringify({ name, graph_json: graph });
    if (serialized === lastSaved.current) {
      draftRef.current = null;
      return;
    }
    const validation = GraphSchema.safeParse(graph);
    if (!validation.success || !name.trim()) {
      draftRef.current = null;
      setValidation(
        validation.success
          ? "请输入流程名称"
          : validation.error.issues.map((i) => i.message).join("；"),
      );
      setSaveStatus("有待修正的配置");
      return;
    }
    draftRef.current = {
      id: selectedId,
      serialized,
      payload: { name, graph_json: graph },
    };
    setValidation("");
    setSaveStatus("等待保存…");
    const timer = setTimeout(() => {
      setSaveStatus("保存中…");
      void flushDraft();
    }, 700);
    return () => clearTimeout(timer);
  }, [graph, name, selectedId, loadedId]);
  useEffect(() => {
    let cancelled = false;
    const related = tasks.filter((t) => t.workflow_id === selectedId);
    Promise.all(related.map((t) => api<TaskDetail>(`/tasks/${t.id}`)))
      .then((details) =>
        Promise.all(
          details
            .filter((t) => t.workflowRun)
            .map((t) =>
              api<WorkflowDetail>(`/workflow-runs/${t.workflowRun!.id}`),
            ),
        ),
      )
      .then((result) => {
        if (cancelled) return;
        setRuns(
          result.sort((a, b) => b.created_at.localeCompare(a.created_at)),
        );
        setRunId((current) =>
          current === "" ||
          current === "latest" ||
          result.some((r) => r.id === current)
            ? current
            : "latest",
        );
      })
      .catch((e) => {
        if (!cancelled) onError(e);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId, revision, onError]);
  function change(node: WorkflowNode) {
    setGraph((g) => ({
      ...g,
      nodes: g.nodes.map((n) => (n.id === node.id ? node : n)),
    }));
  }
  function removeNode() {
    if (!active) return;
    if (graph.nodes.length === 1) {
      onError(new Error("流程至少保留一个节点。"));
      return;
    }
    setGraph((g) => ({
      ...g,
      nodes: g.nodes.filter((n) => n.id !== active.id),
      edges: g.edges.filter(
        (e) => e.source !== active.id && e.target !== active.id,
      ),
    }));
    setSelectedNode(null);
  }
  function insert(type: WorkflowNode["type"]) {
    const next = insertNode(graph, type, insertAt);
    setGraph(next);
    setSelectedNode(next.nodes[graph.nodes.length].id);
    setAdding(false);
  }
  async function switchFlow(id: string) {
    if (
      saveStatus !== "已自动保存" &&
      !window.confirm("当前流程有未保存的修改，确认切换？")
    )
      return;
    setSelectedId(id);
  }
  const nodeRun = preview?.node_runs.find((n) => n.node_id === selectedNode);
  return (
    <div className="workflow-page">
      <div className="workflow-topline">
        <div className="workflow-tabs">
          {workflows.map((w) => (
            <button
              key={w.id}
              className={selectedId === w.id ? "active" : ""}
              onClick={() => void switchFlow(w.id)}
            >
              <GitBranch size={13} />
              {w.name}
            </button>
          ))}
          <button className="text-button" onClick={() => setNewFlow(true)}>
            <Plus size={14} />
            新建流程
          </button>
        </div>
        {workflow && (
          <div className={`save-state ${validation ? "invalid" : ""}`}>
            {saveStatus === "保存中…" ? (
              <LoaderCircle className="spin" size={13} />
            ) : (
              <Check size={13} />
            )}
            <span>{saveStatus}</span>
          </div>
        )}
      </div>
      {!workflow ? (
        <Empty
          title="把重复协作编排成流程"
          description="创建一个流程，连接执行、审查、条件分支和人工审批。"
          action={
            <button className="button primary" onClick={() => setNewFlow(true)}>
              <Plus size={14} />
              创建第一个流程
            </button>
          }
        />
      ) : (
        <>
          <div className="workflow-actions">
            <input
              aria-label="流程名称"
              className="workflow-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
            <div className="workflow-action-right">
              <select
                aria-label="预览工作流运行"
                value={runId}
                onChange={(e) => setRunId(e.target.value)}
              >
                <option value="">模板编辑模式</option>
                <option value="latest">
                  最新一次运行
                  {runs[0] ? ` · ${runs[0].status}` : "（暂无记录）"}
                </option>
                {runs.map((r) => (
                  <option key={r.id} value={r.id}>
                    {date(r.created_at)} · {r.status}
                  </option>
                ))}
              </select>
              <button
                className="button"
                onClick={() => {
                  setInsertAt(undefined);
                  setAdding(true);
                }}
              >
                <Plus size={13} />
                添加步骤
              </button>
              <button
                className="icon-button danger-text"
                aria-label="删除当前流程"
                onClick={async () => {
                  if (
                    window.confirm(
                      `删除流程“${workflow.name}”？已有运行记录的流程可能无法删除。`,
                    )
                  ) {
                    const result = await mutate(
                      `/workflows/${workflow.id}`,
                      "DELETE",
                      undefined,
                      "流程已删除",
                    );
                    if (result) setSelectedId("");
                  }
                }}
              >
                <Trash2 size={14} />
              </button>
            </div>
          </div>
          {validation && (
            <div className="workflow-validation" role="alert">
              {validation}{" "}
              <button
                className="text-button"
                onClick={() => setGraph(structuredClone(workflow.graph_json))}
              >
                恢复上次保存
              </button>
            </div>
          )}
          {saveStatus === "保存失败，请重试" && (
            <button
              className="button"
              onClick={() => setGraph(structuredClone(graph))}
            >
              重新保存
            </button>
          )}
          <div className={`workflow-workspace ${active ? "has-editor" : ""}`}>
            <div className="canvas-viewport" ref={canvasRef}>
              <div className="canvas-hint">
                <span className="mini-dot" /> {graph.nodes.length} 个步骤 ·{" "}
                {graph.edges.length} 条连接<span>点击步骤进行配置</span>
              </div>
              <div
                className="canvas-stage"
                style={{
                  width: geometry.width * zoom,
                  height: geometry.height * zoom,
                }}
              >
                <div
                  className="canvas-scaled"
                  style={{
                    width: geometry.width,
                    height: geometry.height,
                    transform: `scale(${zoom})`,
                  }}
                >
                  <svg
                    width={geometry.width}
                    height={geometry.height}
                    className="workflow-lines"
                    aria-label="流程连接"
                  >
                    <defs>
                      <marker
                        id="arrowhead"
                        markerWidth="7"
                        markerHeight="7"
                        refX="6"
                        refY="3.5"
                        orient="auto"
                      >
                        <path d="M0,0 L7,3.5 L0,7" fill="var(--line-color)" />
                      </marker>
                    </defs>
                    {graph.edges.map((edge, i) => {
                      const from = geometry.positions.get(edge.source),
                        to = geometry.positions.get(edge.target);
                      if (!from || !to) return null;
                      const x1 = from.x + 120,
                        y1 = from.y + 118,
                        x2 = to.x + 120,
                        y2 = to.y;
                      const mid = (y1 + y2) / 2;
                      const t = 0.44,
                        u = 1 - t;
                      const lx =
                          x1 * (u * u * u + 3 * u * u * t) +
                          x2 * (3 * u * t * t + t * t * t),
                        ly =
                          y1 * (u * u * u) +
                          mid * (3 * u * u * t + 3 * u * t * t) +
                          y2 * (t * t * t);
                      return (
                        <g
                          key={`${edge.source}-${edge.target}-${edge.branch ?? ""}-${i}`}
                        >
                          <path
                            className={`flow-edge ${edge.branch ?? ""}`}
                            d={`M${x1},${y1} C${x1},${mid} ${x2},${mid} ${x2},${y2 - 5}`}
                            fill="none"
                            markerEnd="url(#arrowhead)"
                          />
                          {edge.branch && (
                            <g>
                              <rect
                                x={lx - 53}
                                y={ly - 11.5}
                                width="106"
                                height="23"
                                rx="11"
                                className={`branch-label-bg ${edge.branch}`}
                              />
                              <text
                                x={lx}
                                y={ly + 3.5}
                                textAnchor="middle"
                                className={`branch-label ${edge.branch}`}
                              >
                                {edge.branch === "true"
                                  ? "成立 (true)"
                                  : "不成立 (false)"}
                              </text>
                            </g>
                          )}
                        </g>
                      );
                    })}
                  </svg>
                  {graph.edges.map((edge, i) => {
                    const from = geometry.positions.get(edge.source),
                      to = geometry.positions.get(edge.target);
                    if (!from || !to) return null;
                    const x1 = from.x + 120,
                      y1 = from.y + 118,
                      x2 = to.x + 120,
                      y2 = to.y;
                    const mid = (y1 + y2) / 2;
                    const t = edge.branch ? 0.78 : 0.5,
                      u = 1 - t;
                    const bx =
                        x1 * (u * u * u + 3 * u * u * t) +
                        x2 * (3 * u * t * t + t * t * t),
                      by =
                        y1 * (u * u * u) +
                        mid * (3 * u * u * t + 3 * u * t * t) +
                        y2 * (t * t * t);
                    return (
                      <button
                        key={i}
                        className="edge-insert"
                        style={{
                          left: bx,
                          top: by,
                        }}
                        aria-label={`在 ${edge.source} 到 ${edge.target} 之间插入步骤`}
                        onClick={() => {
                          setInsertAt(i);
                          setAdding(true);
                        }}
                      >
                        <Plus size={12} />
                      </button>
                    );
                  })}
                  {graph.nodes.map((node, index) => {
                    const p = geometry.positions.get(node.id)!,
                      Icon = icons[node.type],
                      state = preview?.node_runs.find(
                        (n) => n.node_id === node.id,
                      );
                    const configured =
                      node.type === "condition"
                        ? Boolean(node.expression)
                        : node.type === "shell"
                          ? Boolean(node.command)
                          : true;
                    return (
                      <button
                        key={node.id}
                        className={`flow-node ${node.type} ${selectedNode === node.id ? "selected" : ""} state-${state?.status ?? "idle"}`}
                        style={{ left: p.x, top: p.y }}
                        onClick={() => setSelectedNode(node.id)}
                      >
                        <header>
                          <span className={`node-icon ${node.type}`}>
                            <Icon size={16} />
                          </span>
                          <span className="node-number">
                            STEP {String(index + 1).padStart(2, "0")}
                          </span>
                          <span className={`node-state ${state?.status ?? ""}`}>
                            {state?.status ??
                              (configured ? "已配置" : "待配置")}
                          </span>
                        </header>
                        <strong>{nodeNames[node.type]}</strong>
                        <footer>
                          <span className="node-id" title={node.id}>
                            {node.id}
                          </span>
                          {node.executor && (
                            <ExecutorBadge executor={node.executor} />
                          )}
                        </footer>
                      </button>
                    );
                  })}
                </div>
              </div>
              <div className="canvas-zoom">
                <button
                  className="icon-button"
                  aria-label="缩小画布"
                  onClick={() =>
                    setZoom((z) =>
                      Math.max(0.4, Math.round((z - 0.1) * 10) / 10),
                    )
                  }
                >
                  <ZoomOut size={15} />
                </button>
                <button className="zoom-reset" onClick={() => setZoom(1)}>
                  {Math.round(zoom * 100)}%
                </button>
                <button
                  className="icon-button"
                  aria-label="放大画布"
                  onClick={() =>
                    setZoom((z) =>
                      Math.min(1.5, Math.round((z + 0.1) * 10) / 10),
                    )
                  }
                >
                  <ZoomIn size={15} />
                </button>
              </div>
            </div>
            {active && (
              <aside className="node-editor">
                <header>
                  <div>
                    <small>步骤配置</small>
                    <h3>{nodeNames[active.type]}</h3>
                  </div>
                  <button
                    className="icon-button"
                    aria-label="关闭步骤配置"
                    onClick={() => setSelectedNode(null)}
                  >
                    <X size={17} />
                  </button>
                </header>
                <div className="node-editor-body">
                  <div className="node-id-full">
                    <code>{active.id}</code>
                    <span>{active.type}</span>
                  </div>
                  {["agent", "review"].includes(active.type) && (
                    <>
                      <Field label="执行体">
                        <select
                          value={active.executor ?? "codex"}
                          onChange={(e) =>
                            change({
                              ...active,
                              executor: e.target.value as
                                "codex" | "antigravity",
                              model: undefined,
                            })
                          }
                        >
                          {executors.map(([id, label]) => (
                            <option key={id} value={id}>
                              {label}
                            </option>
                          ))}
                        </select>
                      </Field>
                      <Field label="模型">
                        <ModelSelect
                          executor={active.executor ?? "antigravity"}
                          value={active.model ?? ""}
                          emptyLabel="继承卡片 / 默认模型"
                          onChange={(v) =>
                            change({
                              ...active,
                              model: v || undefined,
                            })
                          }
                        />
                      </Field>
                      <Field label="Prompt 模板">
                        <textarea
                          rows={7}
                          value={active.promptTemplate ?? ""}
                          onChange={(e) =>
                            change({
                              ...active,
                              promptTemplate: e.target.value,
                            })
                          }
                        />
                      </Field>
                      <div className="template-help">
                        <strong>可用变量</strong>
                        {[
                          "{{task.title}}",
                          "{{task.description}}",
                          "{{prev.output}}",
                          "{{steps.<nodeId>.output}}",
                        ].map((v) => (
                          <code key={v}>{v}</code>
                        ))}
                      </div>
                      {active.type === "review" && (
                        <p className="node-help">
                          审查节点须输出 JSON：passed、summary、issues。
                        </p>
                      )}
                    </>
                  )}
                  {active.type === "condition" && (
                    <Field
                      label="条件表达式"
                      hint="支持字段路径、比较符、&&、||、! 与括号。"
                    >
                      <textarea
                        rows={4}
                        value={active.expression ?? ""}
                        onChange={(e) =>
                          change({ ...active, expression: e.target.value })
                        }
                      />
                    </Field>
                  )}
                  {active.type === "shell" && (
                    <>
                      <Field label="可执行命令">
                        <input
                          value={active.command ?? ""}
                          onChange={(e) =>
                            change({ ...active, command: e.target.value })
                          }
                        />
                      </Field>
                      <Field label="参数（每行一个）">
                        <textarea
                          rows={4}
                          value={active.args?.join("\n") ?? ""}
                          onChange={(e) =>
                            change({
                              ...active,
                              args: e.target.value.split("\n"),
                            })
                          }
                        />
                      </Field>
                      <Field label="超时（毫秒）">
                        <input
                          type="number"
                          min="1"
                          max="3600000"
                          value={active.timeout_ms ?? 60000}
                          onChange={(e) =>
                            change({
                              ...active,
                              timeout_ms: Number(e.target.value),
                            })
                          }
                        />
                      </Field>
                    </>
                  )}
                  {active.type === "notify" && (
                    <>
                      <Field label="飞书消息模板">
                        <textarea
                          rows={5}
                          value={active.message ?? ""}
                          onChange={(e) =>
                            change({ ...active, message: e.target.value })
                          }
                        />
                      </Field>
                      <CardEditor node={active} change={change} />
                    </>
                  )}
                  {active.type === "human_gate" && (
                    <div className="node-info">
                      <Hand size={22} />
                      <p>
                        运行到这里会暂停，并将任务置为审核中。你可以在卡片详情中通过继续，或填写意见打回重跑。
                      </p>
                    </div>
                  )}
                  {active.type === "merge" && (
                    <div className="node-info">
                      <Merge size={22} />
                      <p>等待所有上游分支完成或跳过，合并已执行分支的输出。</p>
                    </div>
                  )}
                  <section className="io-contract">
                    <h4>
                      连接 <span>输入 → 输出</span>
                    </h4>
                    <div className="connection-list">
                      {graph.edges.map(
                        (edge, i) =>
                          (edge.source === active.id ||
                            edge.target === active.id) && (
                            <div className="connection-row" key={i}>
                              <span title={`${edge.source} → ${edge.target}`}>
                                {edge.source === active.id
                                  ? "→ " + edge.target
                                  : "← " + edge.source}
                                {edge.branch && (
                                  <small>
                                    {edge.branch === "true" ? "成立" : "不成立"}
                                  </small>
                                )}
                              </span>
                              <button
                                className="icon-button"
                                aria-label={`移除连接 ${i + 1}`}
                                onClick={() =>
                                  setGraph((g) => ({
                                    ...g,
                                    edges: g.edges.filter((_, j) => j !== i),
                                  }))
                                }
                              >
                                <X size={12} />
                              </button>
                            </div>
                          ),
                      )}
                    </div>
                    <Field label="连接来源">
                      <select
                        value={newSource}
                        onChange={(e) => setNewSource(e.target.value)}
                      >
                        <option value="">选择输入步骤</option>
                        {graph.nodes.map((n) => (
                          <option key={n.id} value={n.id}>
                            {n.id}
                          </option>
                        ))}
                      </select>
                    </Field>
                    <Field label="连接目标">
                      <select
                        value={newTarget}
                        onChange={(e) => setNewTarget(e.target.value)}
                      >
                        <option value="">选择输出步骤</option>
                        {graph.nodes.map((n) => (
                          <option key={n.id} value={n.id}>
                            {n.id}
                          </option>
                        ))}
                      </select>
                    </Field>
                    {graph.nodes.find((n) => n.id === newSource)?.type ===
                      "condition" && (
                      <Field label="条件支线">
                        <select
                          value={branch}
                          onChange={(e) => setBranch(e.target.value)}
                        >
                          <option value="true">成立 (true)</option>
                          <option value="false">不成立 (false)</option>
                        </select>
                      </Field>
                    )}
                    <button
                      className="button"
                      disabled={
                        !newSource || !newTarget || newSource === newTarget
                      }
                      onClick={() => {
                        const edge = {
                          source: newSource,
                          target: newTarget,
                          ...(graph.nodes.find((n) => n.id === newSource)
                            ?.type === "condition"
                            ? { branch: branch as "true" | "false" }
                            : {}),
                        };
                        setGraph((g) => ({ ...g, edges: [...g.edges, edge] }));
                        setNewSource("");
                        setNewTarget("");
                      }}
                    >
                      添加连接
                    </button>
                    <p className="node-help">
                      输出契约：
                      {active.type === "review"
                        ? "{ passed, summary, issues }"
                        : active.type === "shell"
                          ? "{ exitCode, stdout, stderr }"
                          : active.type === "condition"
                            ? "true / false"
                            : active.type === "human_gate"
                              ? "{ approved: true }"
                              : active.type === "merge"
                                ? "各已执行上游节点的输出"
                                : "output → 下游步骤"}
                    </p>
                  </section>
                  {nodeRun && (
                    <section className="actual-io">
                      <h4>本次运行 · {nodeRun.status}</h4>
                      {nodeRun.session_id && <code>{nodeRun.session_id}</code>}
                      <details>
                        <summary>输入上下文</summary>
                        <pre>{JSON.stringify(nodeRun.input_json, null, 2)}</pre>
                      </details>
                      <details open>
                        <summary>实际输出</summary>
                        <pre>
                          {JSON.stringify(nodeRun.output_json, null, 2)}
                        </pre>
                      </details>
                    </section>
                  )}
                  <button className="button danger-text" onClick={removeNode}>
                    <Trash2 size={13} />
                    删除此步骤
                  </button>
                </div>
              </aside>
            )}
          </div>
        </>
      )}
      {newFlow && (
        <NewWorkflow
          projectId={projectId}
          mutate={mutate}
          onClose={() => setNewFlow(false)}
          onCreated={setSelectedId}
        />
      )}
      {adding && (
        <Modal
          title={insertAt === undefined ? "添加流程步骤" : "在连接中插入步骤"}
          onClose={() => setAdding(false)}
        >
          <div className="node-picker">
            {nodeTypes.map((type) => {
              const Icon = icons[type];
              return (
                <button key={type} onClick={() => insert(type)}>
                  <span className={`node-icon ${type}`}>
                    <Icon size={19} />
                  </span>
                  <strong>{nodeNames[type]}</strong>
                  <small>{type}</small>
                  <Plus size={14} />
                </button>
              );
            })}
          </div>
        </Modal>
      )}
    </div>
  );
}
function NewWorkflow({
  projectId,
  mutate,
  onClose,
  onCreated,
}: {
  projectId: string;
  mutate: Mutate;
  onClose: () => void;
  onCreated: (id: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <Modal title="新建工作流" onClose={onClose}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          const f = new FormData(e.currentTarget);
          const result = await mutate(
            "/workflows",
            "POST",
            {
              project_id: projectId,
              name: f.get("name"),
              description: f.get("description"),
              graph_json: { nodes: [makeNode("agent", "start")], edges: [] },
            },
            "流程已创建",
          );
          setBusy(false);
          if (result) {
            onCreated(result.id);
            onClose();
          }
        }}
      >
        <div className="form-body">
          <Field label="流程名称">
            <input
              name="name"
              required
              placeholder="例如：实现 → 交叉审查 → 验收"
            />
          </Field>
          <Field label="流程说明">
            <textarea
              name="description"
              rows={3}
              placeholder="这个流程适合处理哪些任务？"
            />
          </Field>
        </div>
        <footer className="modal-footer">
          <Submit busy={busy}>创建工作流</Submit>
        </footer>
      </form>
    </Modal>
  );
}
function CardEditor({
  node,
  change,
}: {
  node: WorkflowNode;
  change: (node: WorkflowNode) => void;
}) {
  const [value, setValue] = useState(
      node.cardTemplate ? JSON.stringify(node.cardTemplate, null, 2) : "",
    ),
    [error, setError] = useState("");
  useEffect(() => {
    setValue(
      node.cardTemplate ? JSON.stringify(node.cardTemplate, null, 2) : "",
    );
    setError("");
  }, [node.id]);
  return (
    <Field
      label="交互卡片 JSON（可选）"
      hint={error || "留空发送文本消息；卡片字符串支持模板变量。"}
    >
      <textarea
        rows={4}
        value={value}
        onChange={(e) => {
          setValue(e.target.value);
          try {
            const card = e.target.value
              ? JSON.parse(e.target.value)
              : undefined;
            if (card && (Array.isArray(card) || typeof card !== "object"))
              throw new Error("需填写 JSON 对象");
            setError("");
            change({ ...node, cardTemplate: card });
          } catch {
            setError("JSON 格式无效，此卡片配置尚未保存。");
          }
        }}
      />
    </Field>
  );
}
