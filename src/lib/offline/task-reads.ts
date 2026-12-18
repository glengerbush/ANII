import { projectOrder } from '../domain/project-order';
import { durationMinutes } from '../domain/rules';
import type { Plan, Row } from './plan';

type TaskRow = Row & { id: number; title: string; state: string; details: string };

function append<T>(groups: Map<number, T[]>, id: number, item: T) {
  const group = groups.get(id);
  if (group) group.push(item);
  else groups.set(id, [item]);
}

// All indexes belong to this projection. The Projects list needs only summaries,
// so leave dependency details and Task labels until a view requests them.
export function taskReads(plan: Plan, changed: Set<string>) {
  const tasks = plan.rows('tasks').filter((t) => t.state !== 'dropped') as TaskRow[];
  const index = new Map(tasks.map((t) => [t.id, t]));
  const edges = plan.rows('dependencies');
  const blocked = new Set<number>();
  for (const e of edges) if (index.get(e.prerequisite_task_id)?.state !== 'completed') blocked.add(e.task_id);

  const links = plan.projectSlots(undefined, index).sort(projectOrder).map(slot => slot.link);
  const members = new Map<number, Row[]>();
  for (const l of links) {
    const task = index.get(l.task_id);
    if (task) append(members, l.project_id, task);
  }
  const projects: (Row & { id: number; completed_at: string | null })[] = plan
    .rows('projects')
    .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
    .map((p) => {
      const set = members.get(p.id) ?? [];
      const open = set.filter((t) => t.state === 'open');
      return {
        ...p,
        id: p.id, completed_at: p.completed_at,
        pending: changed.has(p.key),
        open_count: open.length,
        completed_count: set.length - open.length,
        unestimated_count: open.filter((t) => !t.duration_bucket).length,
        blocked_count: open.filter((t) => blocked.has(t.id)).length,
        remaining_minutes: open.reduce((n, t) => n + (durationMinutes[t.duration_bucket] ?? 0), 0),
        remaining_open_ended: open.filter((t) => t.duration_bucket === '2h+').length,
        next_task: open.find((t) => !blocked.has(t.id))?.title ?? null,
      };
    });

  function details() {
    // Keep membership positions for IDs and alphabetical order for display names.
    const projectIds = new Map<number, number[]>();
    const projectNames = new Map<number, string[]>();
    for (const l of links) append(projectIds, l.task_id, l.project_id);
    for (const p of projects) for (const t of members.get(p.id) ?? []) append(projectNames, t.id, p.name);

    const taskMeta: Row = {};
    for (const t of tasks) taskMeta[t.id] = { prerequisites: [], dependents: [], history: t.history ?? [] };
    for (const e of edges) {
      const task = index.get(e.task_id);
      const pre = index.get(e.prerequisite_task_id);
      taskMeta[e.task_id]?.prerequisites.push({ ...e, title: pre?.title, state: pre?.state });
      taskMeta[e.prerequisite_task_id]?.dependents.push({ ...e, title: task?.title, state: task?.state });
    }
    return { projectIds, projectNames, taskMeta };
  }
  return { tasks, projects, members, blocked, details };
}
