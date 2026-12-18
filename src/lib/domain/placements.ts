import { assertFocusCapacity, FOCUS_LIMIT, type TaskState } from './rules';

export type Section = 'focus' | 'also';
export type PlacementRow = {
  task_id: number;
  position: number;
  focus_position: number | null;
  queued: number;
};

export type Visibility = {
  state: TaskState;
  start_date: string | null;
  assignee_id: number | null;
  hidden: boolean | number;
};

// Both adapters supply one entry per Task for a single Profile and day.
// A null position means this Profile has never placed the Task.
export type PlacementInput = Visibility & {
  task_id: number;
  created_at: string;
  position: number | null;
  focus_position: number | null;
  queued: number | null;
};

// First place any Tasks already due on the plan day. Only then can the
// change introduce another arrival. Persist the original day on the action
// itself so delayed Schedules and Completion history retain their dates.
export function changeVisibility<T>(
  actionDay: string,
  planDay: string,
  reconcile: (day: string) => T,
  change: (day: string) => void,
) {
  const before = reconcile(planDay);
  change(actionDay);
  const after = reconcile(planDay);
  return { before, after };
}

export function historicalDismissal(actionDay: string, planDay: string, state: TaskState) {
  return actionDay !== planDay || state === 'completed';
}

// Queue up claims unscheduled work and shares work assigned elsewhere.
// A delayed command still belongs to the day on which the user acted.
export function queueSchedule(start: string | null, owner: number | null, person: number, day: string) {
  return {
    start_date: start && start < day ? start : day,
    assignee_id: !start || owner === person ? person : null,
  };
}

export function visible(task: Visibility, profileId: number, day: string) {
  return (
    task.state === 'open' &&
    task.start_date !== null &&
    task.start_date <= day &&
    (task.assignee_id === null || task.assignee_id === profileId) &&
    !task.hidden
  );
}

// The owner may have dismissed this Task today. Use that Profile's
// visibility when deciding if a personal Queue up can still be replayed.
export function queueBlock(task: Visibility, actor: number, day: string, adding: boolean) {
  if (task.state !== 'open') return 'This task is no longer open.';
  const owner = task.assignee_id;
  if (adding && owner !== null && owner !== actor && visible(task, owner, day))
    return 'This task is in another person’s queue. Use the server version or change the assignment.';
}

const focusOrder = (a: PlacementRow, b: PlacementRow) =>
  a.focus_position! - b.focus_position! || a.task_id - b.task_id;

export function reconcilePlacements(tasks: PlacementInput[], profileId: number, day: string) {
  const rows = new Map<number, PlacementRow>();
  const changes = new Map<number, PlacementRow>();
  const transitions: PlacementInput[] = [];
  let first = 0,
    end = -1,
    top = 0;

  for (const t of tasks) {
    if (t.position === null) continue;
    first = Math.min(first, t.position);
    rows.set(t.task_id, {
      task_id: t.task_id,
      position: t.position,
      focus_position: t.focus_position,
      queued: t.queued!,
    });
  }
  const missing = tasks
    .filter((t) => t.position === null && t.state !== 'dropped')
    .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.task_id - b.task_id);
  for (const t of missing) {
    const row = { task_id: t.task_id, position: --first, focus_position: null, queued: 0 };
    rows.set(t.task_id, row);
    changes.set(t.task_id, row);
  }

  const backlog: PlacementRow[] = [];
  for (const t of tasks) {
    const row = rows.get(t.task_id);
    if (!row) continue;
    const eligible = visible(t, profileId, day);
    if (Boolean(row.queued) !== eligible) transitions.push(t);
    if (!row.queued) top = Math.min(top, row.position);
    else if (eligible) end = Math.max(end, row.position);
    if (t.state === 'open') backlog.push(row);
  }
  // Never let insertion order or sync revisions decide simultaneous arrivals.
  const returning = new Set<number>();
  transitions.sort((a, b) => (a.start_date ?? '').localeCompare(b.start_date ?? '') || a.task_id - b.task_id);
  for (const t of transitions) {
    const row = rows.get(t.task_id)!;
    row.queued = Number(visible(t, profileId, day));
    row.position = row.queued ? ++end : --top;
    if (row.queued) returning.add(row.task_id);
    changes.set(row.task_id, row);
  }

  // A hidden or completed Task retains its preference, but cannot evict
  // priorities that are already visible when it returns.
  const focus = backlog
    .filter((r) => r.queued && r.focus_position !== null)
    .sort((a, b) => Number(returning.has(a.task_id)) - Number(returning.has(b.task_id)) || focusOrder(a, b));
  for (const row of focus.slice(FOCUS_LIMIT)) {
    row.focus_position = null;
    changes.set(row.task_id, row);
  }
  backlog.sort((a, b) => b.queued - a.queued || a.position - b.position || a.task_id - b.task_id);
  return { backlog, changes: [...changes.values()] };
}

export function sectionRows(backlog: PlacementRow[], section: Section) {
  if (section === 'focus')
    return backlog.filter((r) => r.queued && r.focus_position !== null).sort(focusOrder);
  return backlog.filter((r) => r.queued && r.focus_position === null);
}

export function nowPlacements(backlog: PlacementRow[]) {
  return (['focus', 'also'] as const).flatMap((section) =>
    sectionRows(backlog, section).map((r, position) => ({
      taskId: r.task_id,
      queued: true,
      section,
      position,
    })),
  );
}

export type MoveAnchor = { anchorId: number; edge: 'before' | 'after' };

// Anchor to the visible Task crossed by the move. A stale absolute position
// alone can skip a neighbor if an earlier Task leaves the list.
export function moveAnchor(ids: number[], moving: number, position: number): MoveAnchor | undefined {
  const from = ids.indexOf(moving);
  const others = ids.filter(id => id !== moving);
  if (!others.length) return;
  const at = Math.max(0, Math.min(position, others.length));
  const after = at === others.length || (from >= 0 && at > from);
  return { anchorId: others[after ? at - 1 : at], edge: after ? 'after' : 'before' };
}

// Resolve a stable destination against the current queue. Review and replay
// must agree about whether another attempt is possible.
export function nowDestination(
  rows: PlacementRow[],
  taskId: number,
  section: Section,
  anchor: number | null | undefined,
  edge: 'before' | 'after',
) {
  const moving = rows.find((r) => r.task_id === taskId && r.queued);
  const others = sectionRows(rows, section).filter((r) => r !== moving);
  const index = anchor === undefined ? 0 : others.findIndex((r) => r.task_id === anchor);
  const blocked = !moving
    ? 'This task is no longer queued up.'
    : index < 0
      ? 'The destination task moved or was deleted. Choose a new position in Now.'
      : section === 'focus' && others.length >= FOCUS_LIMIT
        ? 'Focus is full. Free a spot and sync again, or use the server position.'
        : undefined;
  return { blocked, position: anchor === undefined ? 0 : index + Number(edge === 'after') };
}

function reorder(group: PlacementRow[], moving: PlacementRow, at: number) {
  const ordered = group.filter((r) => r !== moving);
  ordered.splice(at, 0, moving);
  return ordered.every((r, i) => r === group[i]) ? [] : ordered;
}

export function moveBacklog(
  backlog: PlacementRow[],
  taskId: number,
  anchorId: number,
  edge: 'before' | 'after',
  group: 'queued' | 'unqueued',
) {
  if (!['before', 'after'].includes(edge) || !['queued', 'unqueued'].includes(group))
    throw Error('Choose a valid move.');
  const rows = backlog.filter((r) => Boolean(r.queued) === (group === 'queued'));
  const task = rows.find((r) => r.task_id === taskId);
  const index = rows.filter((r) => r !== task).findIndex((r) => r.task_id === anchorId);
  if (!task || (index < 0 && taskId !== anchorId))
    throw Error('The queue changed. Reload before moving this task.');
  if (taskId === anchorId) return [];
  return reorder(rows, task, index + Number(edge === 'after')).map((r, position) => ({ ...r, position }));
}

export function moveNow(backlog: PlacementRow[], taskId: number, section: Section, position: number) {
  if (!['focus', 'also'].includes(section) || !Number.isInteger(position))
    throw Error('Choose a valid section and position.');
  const task = backlog.find((r) => r.task_id === taskId && r.queued);
  if (!task) throw Error('Task is not queued up.');
  const group = sectionRows(backlog, section);
  if (section === 'focus' && task.focus_position === null) assertFocusCapacity(group.length);
  const at = Math.max(0, Math.min(position, group.length - Number(group.includes(task))));
  const ordered = reorder(group, task, at);
  if (!ordered.length) return { at, changes: [] };
  if (section === 'focus')
    return { at, changes: ordered.map((r, focus_position) => ({ ...r, focus_position })) };

  // Queue moves reuse Queue slots in Backlog. Focus keeps its Backlog slots.
  const slots = new Set(ordered);
  let index = 0;
  const changes = backlog
    .filter((r) => r.queued)
    .map((row, position) =>
      slots.has(row) ? { ...ordered[index++], position, focus_position: null } : { ...row, position },
    );
  return { at, changes };
}
