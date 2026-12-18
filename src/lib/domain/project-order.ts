// Restored memberships can share a slot. A newer Task wins the tie, including
// the final ID tie-break for Tasks created in the same second.
export type ProjectSlot = { task_id: number; state: string; position: number; created_at: string };

export function projectOrder(a: ProjectSlot, b: ProjectSlot) {
  return a.position - b.position ||
    (a.created_at === b.created_at ? b.task_id - a.task_id : a.created_at > b.created_at ? -1 : 1);
}

// Reorder only open Tasks. Renumber every slot, including the fixed slots
// held for completed Tasks, so a move across a tie survives a reload.
export function moveProjectSlots<T extends ProjectSlot>(slots: T[], id: number, anchor: number, edge: 'before' | 'after') {
  if (edge !== 'before' && edge !== 'after') throw Error('Choose a valid move.');
  const ordered = [...slots].sort(projectOrder);
  const open = ordered.filter(slot => slot.state === 'open');
  const from = open.findIndex(slot => slot.task_id === id);
  if (from < 0 || !open.some(slot => slot.task_id === anchor))
    throw Error('The project changed. Reload before moving this task.');
  if (id === anchor) return [];
  const [moving] = open.splice(from, 1);
  open.splice(open.findIndex(slot => slot.task_id === anchor) + Number(edge === 'after'), 0, moving);
  let next = 0;
  return ordered.map(slot => slot.state === 'open' ? open[next++] : slot);
}
