import { nowDestination, sectionRows, type PlacementRow } from './placements';

export type Row = Record<string, any>;
export type Entity = 'projects' | 'tasks' | 'profiles' | 'chores';

// Each implementation reads the current state of one command. Arrays of keys
// are sorted here so SQLite and local insertion order cannot affect equality.
export interface Observations {
  get(kind: Entity, key: string): Row;
  keyFor(kind: Entity, id: number): string;
  schedule(id: number): Row | undefined;
  dismissedProfiles(taskId: number, day: string): number[];
  projectMembers(id: number): string[];
  labels(task: number): string[];
  dependencies(task: number): string[];
  linked(task: number, kind: 'projects' | 'tasks', id: number): boolean;
  assignees(id: number): number[];
  occurrence(a: Row): Row;
  outstanding(id: number): Row | undefined;
  projectGroup(id: number): Row[];
  moveVersion(person: number, task: number): number;
  placements(person: number, day: string): PlacementRow[];
}

export function moveGroup(source: Observations, a: Row, person: number, day: string): Row[] {
  if (a.op === 'projectMove') return source.projectGroup(source.get('projects', a.project).id);
  const rows = source.placements(person, day);
  if (a.op === 'nowMove') return sectionRows(rows, a.section);
  return rows.filter((r) => Boolean(r.queued) === (a.group === 'queued'));
}

export function inspectListMove(source: Observations, a: Row, person: number, day: string) {
  const id = source.get('tasks', a.target).id;
  const group = moveGroup(source, a, person, day);
  const i = group.findIndex((r) => r.task_id === id);
  const neighbor = (n: number) => (i >= 0 && group[n] ? source.keyFor('tasks', group[n].task_id) : null);
  const moveVersion = a.op === 'projectMove' ? (group[i]?.moveVersion ?? 0) : source.moveVersion(person, id);
  const original = { before: neighbor(i - 1), after: neighbor(i + 1), inside: i >= 0, moveVersion };
  let destination = -1;
  try {
    const anchor = source.get('tasks', a.ref).id;
    destination = group.findIndex((r) => r.task_id === anchor);
  } catch {
    /* A deleted destination has no valid position. */
  }
  const blocked =
    i < 0
      ? 'This task is no longer in the list.'
      : destination < 0
        ? 'The destination task moved or was deleted. Choose a new position in the list.'
        : undefined;
  return { original, blocked };
}

// Neighbors describe the original location for review. A different Task
// leaving the list cannot invalidate an explicit move of this one.
export function sameListMoveSource(before: string, current: ReturnType<typeof inspectListMove>['original']) {
  const prior = JSON.parse(before);
  if (!prior?.inside || !current.inside) return false;
  if (prior.moveVersion === undefined)
    return prior.before === current.before && prior.after === current.after;
  return prior.moveVersion === current.moveVersion;
}

export function inspectNowMove(source: Observations, a: Row, person: number, day: string) {
  const task = source.get('tasks', a.target).id;
  const rows = source.placements(person, day);
  const row = rows.find((r) => r.task_id === task && r.queued);
  const section = !row ? null : row.focus_position === null ? 'also' : 'focus';
  const original = { section, moveVersion: source.moveVersion(person, task) } as const;
  let anchor: number | null | undefined;
  if (a.ref) {
    try {
      anchor = source.get('tasks', a.ref).id;
    } catch {
      anchor = null;
    } // A deleted anchor must not become an unanchored move.
  }
  return { rows, original, ...nowDestination(rows, task, a.section, anchor, a.edge) };
}

/** Wire precondition and human-readable conflict values for an offline change. */
export function observe(source: Observations, a: Row, person: number, day: string): Row {
  const profile = (id: number | null | undefined) => (id == null ? null : source.keyFor('profiles', id));
  if (a.op === 'newChore') return {};
  if (a.op === 'projectState' || a.op === 'deleteProject') {
    const p = source.get('projects', a.target);
    // Count transitions, including provisional ones. A completion timestamp
    // disappears on reopening and device timestamps may differ from SQLite.
    const state = { state: p.state, stateVersion: p.stateVersion ?? 0 };
    if (a.op === 'projectState') return state;
    return { ...state, name: p.name, tasks: source.projectMembers(p.id).sort() };
  }
  if (['editChore', 'active', 'check', 'assignChore'].includes(a.op)) {
    const c = source.get('chores', a.target);
    if (!a.due) {
      const open = source.outstanding(c.id);
      return {
        revision: c.revision,
        title: c.title,
        notes: c.notes,
        rule: c.rule,
        active: !!c.active,
        people: source.assignees(c.id).map(profile),
        turn: c.turnVersion ?? 0,
        outstanding: open
          ? {
              first: open.due_date,
              last: open.last_due_date,
              count: open.occurrence_count,
              person: profile(open.assignee_id),
            }
          : null,
      };
    }
    const o = source.occurrence(a);
    return {
      rule: c.revision,
      person: profile(o.assignee_id),
      completed: !!o.completed_at,
      through: o.last_due_date,
      count: o.occurrence_count,
      turn: c.turnVersion ?? 0,
    };
  }
  const task = source.get('tasks', a.target);
  switch (a.op) {
    case 'link':
      return { linked: source.linked(task.id, 'projects', source.get('projects', a.ref).id) };
    case 'dependency': {
      const has = (key: string) => source.linked(task.id, 'tasks', source.get('tasks', key).id);
      return { linked: has(a.ref), previous: a.old ? has(a.old) : null };
    }
    case 'nowMove':
      return inspectNowMove(source, a, person, day).original;
    case 'projectMove':
    case 'backlogMove':
      return inspectListMove(source, a, person, day).original;
  }
  const s = source.schedule(task.id);
  const info = {
    state: task.state, start: s?.start_date ?? null, assignee: profile(s?.assignee_id),
    scheduleVersion: task.scheduleVersion ?? 0,
  };
  // Reassigning restores visibility. Only the intended recipients' dismissals
  // on the action day can conflict. Keep the common no-dismissal wire shape.
  if (a.op === 'schedule' && a.start && a.start <= day) {
    const dismissed = source.dismissedProfiles(task.id, day)
      .map(id => source.keyFor('profiles', id))
      .filter(key => !a.owner || a.owner === key)
      .sort();
    if (dismissed.length) return { ...info, dismissed };
  }
  if (a.op !== 'state' && a.op !== 'deleteTask') return info;
  // Earlier local edits invalidate a numeric revision. The projected fields
  // include those edits and still detect a peer changing the work itself.
  const content = {
    ...info,
    stateVersion: task.stateVersion ?? 0,
    title: task.title,
    details: task.details,
    duration: task.duration_bucket,
    due: task.due_at,
    effort: task.remaining_effort_minutes,
    lead: task.lead_time_days,
  };
  if (a.op === 'state') return content;
  return {
    ...content,
    labels: source.labels(task.id).sort(),
    dependencies: source.dependencies(task.id).sort(),
  };
}
