import type { Task } from "@agy-taskboard/shared";
export function planMove(
  tasks: Task[],
  id: string,
  status: Task["status"],
  beforeId?: string,
) {
  const task = tasks.find((t) => t.id === id);
  if (!task || beforeId === id) return [];
  const column = tasks
    .filter(
      (t) =>
        t.project_id === task.project_id && t.status === status && t.id !== id,
    )
    .sort((a, b) => a.position - b.position);
  const before = beforeId ? column.findIndex((t) => t.id === beforeId) : -1;
  column.splice(before < 0 ? column.length : before, 0, task);
  return column.flatMap((item, index) => {
    const position = index * 1024;
    const changedStatus = item.id === id && item.status !== status;
    return position !== item.position || changedStatus
      ? [
          {
            id: item.id,
            patch: { position, ...(changedStatus ? { status } : {}) },
          },
        ]
      : [];
  });
}
