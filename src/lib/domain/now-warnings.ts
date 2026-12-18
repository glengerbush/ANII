import { durationMinutes } from './rules';

export type WarningTask = {
  id: number;
  key: string;
  title: string;
  blocked: number;
  due_at: string | null;
  duration_bucket: string | null;
};

// A different Task or changed warning should alert again. Placement changes,
// temporary numeric IDs and wording differences must not cancel a dismissal.
export function nowWarnings(tasks: readonly WarningTask[], day: string, capacity: number) {
  const warnings: { kind: 'blocked' | 'overdue' | 'capacity'; taskId: number; message: string }[] = [];
  const facts: string[] = [];
  const estimates: string[] = [];
  let planned = 0;
  for (const task of tasks) {
    if (task.blocked) {
      warnings.push({ kind: 'blocked', taskId: task.id, message: task.title + ' has an incomplete prerequisite' });
      facts.push(JSON.stringify(['blocked', task.key, task.title]));
    }
    if (task.due_at && task.due_at < day) {
      warnings.push({ kind: 'overdue', taskId: task.id, message: task.title + ' is past due' });
      facts.push(JSON.stringify(['overdue', task.key, task.title, task.due_at]));
    }
    const minutes = durationMinutes[task.duration_bucket ?? ''] ?? 0;
    planned += minutes;
    if (minutes) estimates.push(task.key + '/' + minutes);
  }
  if (planned > capacity) {
    warnings.push({ kind: 'capacity', taskId: 0,
      message: `Planned duration (${planned}m) exceeds daily capacity (${capacity}m)` });
    facts.push(JSON.stringify(['capacity', capacity, estimates.sort()]));
  }
  return { warnings, warningKey: JSON.stringify([day, facts.sort()]) };
}
