import { nextChoreDate } from '../domain/chores';
import { required, type Plan, type Row } from './plan';

// Match SQLite's NOCASE ordering for chore titles, independent of device locale.
function choreOrder(a: Row, b: Row) {
  const fold = (s: string) => s.replace(/[A-Z]/g, letter => letter.toLowerCase());
  const left = fold(a.title), right = fold(b.title);
  return left < right ? -1 : left > right ? 1 : a.id - b.id;
}

// Now only needs this Profile’s outstanding turns. Select rows before
// attaching names and Notes so old completions cost no additional lookups.
export function choreReads(plan: Plan, day: string, changed: Set<string>, profile: (id: number) => string | null, person?: number) {
  const chores = plan.rows('chores');
  const byId = new Map(chores.map(c => [c.id, c]));
  const occurrences = plan.rows('chore_occurrences');
  function describe(o: Row): Row {
    const c = required(byId.get(o.chore_id));
    return {
      ...o,
      pending: changed.has(c.key),
      title: c.title,
      notes: c.notes,
      assignee_name: profile(o.assignee_id),
      completed_by_name: profile(o.completed_by),
    };
  }
  const dueChores = occurrences
    .filter(o => !o.completed_at && o.due_date <= day &&
      (person === undefined || o.assignee_id == null || o.assignee_id === person))
    .map(describe)
    .sort((a, b) => a.due_date.localeCompare(b.due_date) || choreOrder(a, b));
  if (person !== undefined) return { dueChores };

  const rotations = new Map<number, number[]>();
  for (const row of [...plan.rows('chore_assignees')].sort((a, b) => a.position - b.position)) {
    const ids = rotations.get(row.chore_id) ?? [];
    ids.push(row.profile_id);
    rotations.set(row.chore_id, ids);
  }
  return {
    date: day,
    dueChores,
    completedChores: occurrences
      .filter(o => o.completed_at)
      .sort((a, b) =>
        (b.completionSequence ?? 0) - (a.completionSequence ?? 0) ||
        b.completed_at.localeCompare(a.completed_at) || b.id - a.id)
      .slice(0, 100)
      .map(describe),
    chores: chores.sort((a, b) => b.active - a.active || choreOrder(a, b)).map(c => {
      const rule = JSON.parse(c.rule);
      return {
        ...c,
        rule,
        pending: changed.has(c.key),
        active: !!c.active,
        assigneeIds: rotations.get(c.id) ?? [],
        nextDate: c.active ? nextChoreDate(rule, day) : null,
      };
    }),
  };
}
