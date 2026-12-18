export type TaskState = 'open' | 'completed' | 'dropped';
export const durationMinutes: Record<string, number> = { '15m': 15, '30m': 30, '1h': 60, '2h+': 120 };

export function transitionTask(from: TaskState, to: TaskState): TaskState {
  if (from === 'dropped' && to === 'completed') throw new Error('Archived legacy tasks cannot be completed');
  if (!['open','completed','dropped'].includes(to)) throw new Error('Unsupported task state');
  return to;
}

// Completion keeps existing labels. Only a new membership needs an active Project.
export function projectMembershipBlock(state:string, alreadyLinked=false) {
  if (state !== 'active' && !alreadyLinked) return 'Reopen this project before adding tasks.';
}

export const FOCUS_LIMIT = 3;
export function assertFocusCapacity(current: number, adding = 1): void {
  if (current + adding > FOCUS_LIMIT) throw new Error('Focus cannot exceed three tasks');
}

export function wouldCreateCycle(edges: Array<[number, number]>, taskId: number, prerequisiteId: number): boolean {
  if (taskId === prerequisiteId) return true;
  const outgoing = new Map<number, number[]>();
  for (const [task, pre] of edges) outgoing.set(task, [...(outgoing.get(task) ?? []), pre]);
  return closesCycle(outgoing, taskId, prerequisiteId);
}

// Capture also uses temporary string references and applies several proposed
// changes to the same graph. Only the path check is shared with single edits.
export function closesCycle<T>(outgoing: ReadonlyMap<T, readonly T[]>, task: T, prerequisite: T) {
  const stack = [prerequisite];
  const seen = new Set<T>();
  while (stack.length) {
    const current = stack.pop()!;
    if (current === task) return true;
    if (seen.has(current)) continue;
    seen.add(current);
    for (const next of outgoing.get(current) ?? []) stack.push(next);
  }
  return false;
}
