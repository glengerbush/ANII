import type { Sqlite } from './repository';

type Link = { task_id: number; prerequisite_id: number; depth: number };
type Fact = { prerequisite_title: string; prerequisite_state: string };

// Breadth-first traversal keeps the shortest depth even when paths converge.
// Limit both graph work and the payload sent to Check plan.
export function prerequisiteContext(db: Sqlite, roots: number[]) {
  const chains: (Link & Fact)[] = [];
  const result = (truncated: boolean) => ({ prerequisiteChains: chains, prerequisitesTruncated: truncated });
  if (!roots.length) return result(false);
  const edges = db
    .prepare('SELECT prerequisite_task_id FROM dependencies WHERE task_id=? ORDER BY prerequisite_task_id')
    .pluck();
  const describe = db.prepare(
    'SELECT title prerequisite_title, state prerequisite_state FROM tasks WHERE id=?',
  );
  // Include the array brackets and separators in the wire budget.
  let bytes = 2,
    visitedEdges = 0;
  for (const task_id of new Set(roots)) {
    const seen = new Set([task_id]);
    const queue = [{ id: task_id, depth: 0 }];
    for (let i = 0; i < queue.length; i++) {
      const { id, depth } = queue[i];
      for (const prerequisite_id of edges.iterate(id) as Iterable<number>) {
        if (++visitedEdges > 10_000) return result(true);
        if (seen.has(prerequisite_id)) continue;
        seen.add(prerequisite_id);
        const row = {
          task_id,
          prerequisite_id,
          depth: depth + 1,
          ...(describe.get(prerequisite_id) as Fact),
        };
        bytes += Buffer.byteLength(JSON.stringify(row)) + Number(chains.length > 0);
        if (bytes > 32_000) return result(true);
        chains.push(row);
        queue.push({ id: prerequisite_id, depth: row.depth });
      }
    }
  }
  return result(false);
}
