// Share literal matching and deterministic ordering across JS runtimes.
export function matchesText(title: string, details: string, query: string) {
  const term = query.toLowerCase();
  return title.toLowerCase().includes(term) || details.toLowerCase().includes(term);
}
export type Scheduled = { id: number; start_date: string | null; title: string };
function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}
export function scheduledOrder(a: Scheduled, b: Scheduled) {
  return (
    compare(a.start_date ?? '', b.start_date ?? '') ||
    compare(a.title.toLowerCase(), b.title.toLowerCase()) ||
    a.id - b.id
  );
}

type Query = Record<string, string | undefined>;

export function filterId(value?: string) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

// Another Profile can remove a filter option while this URL is open.
function available(value: string | undefined, ids: readonly number[]) {
  const id = filterId(value);
  return id && ids.includes(id) ? id : undefined;
}

export function backlogFilters(query: Query, profiles: readonly number[], projects: readonly number[]) {
  const { assignee, creator, project, state } = query;
  return {
    q: query.q ?? '',
    project: project === 'none' ? project : available(project, projects),
    state: state === 'blocked' ? state : undefined,
    due: query.due === '1',
    assignee: assignee === 'everyone' || assignee === 'unassigned' ? assignee : available(assignee, profiles),
    creator: creator === 'unknown' ? creator : available(creator, profiles),
  } as const;
}

// History has just two controls. A Backlog-only filter in a saved URL
// must not silently narrow a Completed search.
export function historyFilters(query: Query, projects: readonly number[]) {
  return { q: query.q?.trim() ?? '', project: available(query.project, projects) };
}
