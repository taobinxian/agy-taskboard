import type { Graph, WorkflowNode } from "@agy-taskboard/shared";
export const nodeTypes = [
  "agent",
  "review",
  "condition",
  "merge",
  "shell",
  "human_gate",
  "notify",
] as const;
export const nodeNames: Record<WorkflowNode["type"], string> = {
  agent: "AI 执行",
  review: "交叉审查",
  condition: "条件分支",
  merge: "分支合流",
  shell: "运行命令",
  human_gate: "人工审批",
  notify: "发送通知",
};
export function makeNode(type: WorkflowNode["type"], id: string): WorkflowNode {
  return {
    id,
    type,
    ...(["agent", "review"].includes(type)
      ? {
          executor: "codex" as const,
          promptTemplate:
            "{{task.title}}\n{{task.description}}\n{{prev.output}}",
        }
      : {}),
    ...(type === "condition"
      ? { expression: "steps.review.passed == true" }
      : {}),
    ...(type === "shell"
      ? { command: "npm", args: ["test"], timeout_ms: 60000 }
      : {}),
    ...(type === "notify"
      ? { message: "任务 {{task.title}} 已完成，请验收。" }
      : {}),
  };
}
export function insertNode(
  graph: Graph,
  type: WorkflowNode["type"],
  edgeIndex?: number,
): Graph {
  const g = structuredClone(graph),
    id = `${type}_${crypto.randomUUID().slice(0, 6)}`,
    node = makeNode(type, id);
  g.nodes.push(node);
  const edge =
    edgeIndex === undefined ? undefined : g.edges.splice(edgeIndex, 1)[0];
  const sinks = graph.nodes.filter(
    (n) => !graph.edges.some((e) => e.source === n.id),
  );
  if (edge) g.edges.push({ ...edge, target: id });
  else for (const sink of sinks) g.edges.push({ source: sink.id, target: id });
  if (type === "condition") {
    const yes = id + "_yes",
      no = id + "_no",
      merge = id + "_merge";
    g.nodes.push(
      makeNode("agent", yes),
      makeNode("agent", no),
      makeNode("merge", merge),
    );
    g.edges.push(
      { source: id, target: yes, branch: "true" },
      { source: id, target: no, branch: "false" },
      { source: yes, target: merge },
      { source: no, target: merge },
    );
    if (edge) g.edges.push({ source: merge, target: edge.target });
  } else if (edge) g.edges.push({ source: id, target: edge.target });
  return g;
}
export function layout(graph: Graph) {
  const ranks = new Map<string, number>(),
    pending = new Set(graph.nodes.map((n) => n.id));
  for (let i = 0; i <= graph.nodes.length && pending.size; i++)
    for (const id of [...pending]) {
      const parents = graph.edges.filter((e) => e.target === id);
      if (parents.every((e) => ranks.has(e.source))) {
        ranks.set(
          id,
          parents.length
            ? Math.max(...parents.map((e) => ranks.get(e.source)!)) + 1
            : 0,
        );
        pending.delete(id);
      }
    }
  const groups = new Map<number, string[]>();
  for (const n of graph.nodes) {
    const rank = ranks.get(n.id) ?? 0;
    groups.set(rank, [...(groups.get(rank) ?? []), n.id]);
  }
  const width = Math.max(
      820,
      Math.max(...[...groups.values()].map((ids) => ids.length)) * 288 + 80,
    ),
    positions = new Map<string, { x: number; y: number }>();
  for (const [rank, ids] of groups)
    ids.forEach((id, i) =>
      positions.set(id, {
        x: width / 2 - (ids.length * 288) / 2 + i * 288 + 24,
        y: 48 + rank * 244,
      }),
    );
  return { positions, width, height: Math.max(520, groups.size * 244 + 80) };
}
