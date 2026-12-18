type CompletedProject = {
  id: number;
  completion_day?: string | null;
  completed_at: string | null;
  completionSequence?: number;
};

// The action day survives restarts, late uploads and changes in the viewer's timezone.
// Keep the timestamp fallback for history written before action days were recorded.
export function projectCompletionLabel(project: CompletedProject) {
  if (project.completion_day)
    return new Date(project.completion_day + 'T12:00:00Z').toLocaleDateString(undefined, { timeZone: 'UTC' });
  return project.completed_at
    ? new Date(project.completed_at.replace(' ', 'T') + 'Z').toLocaleDateString()
    : '';
}

function day(p: CompletedProject) {
  return p.completion_day ?? p.completed_at?.slice(0, 10) ?? '';
}

export function recentProjectsFirst(a: CompletedProject, b: CompletedProject) {
  return day(b).localeCompare(day(a)) ||
    (b.completionSequence ?? 0) - (a.completionSequence ?? 0) ||
    (b.completed_at ?? '').localeCompare(a.completed_at ?? '') || b.id - a.id;
}
