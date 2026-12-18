import { z } from 'zod';

export const projectNameSchema = z
  .string()
  .trim()
  .min(1, 'Project name is required')
  .max(1000, 'Project names must be at most 1,000 characters.')
  .refine((name) => !name.includes('\0'), 'Remove null characters from the project name.');

export function checkedProjectName(raw: string) {
  const parsed = projectNameSchema.safeParse(raw);
  if (!parsed.success) throw Error(parsed.error.issues[0].message);
  return parsed.data;
}

// Reopening and completing again leaves the same state, but a different
// completion. Compare the transition count the user actually saw.
export function checkProjectCompletion(expected: string | undefined, current = 0) {
  if (expected !== undefined && expected !== String(current))
    throw Error('Project completion changed. Refresh and review the project before continuing.');
}

export function projectCompleted(value: unknown) {
  if (value !== 'true' && value !== 'false') throw Error('Choose a valid project and completion state.');
  return value === 'true';
}

export type ProjectAction = 'create' | 'rename' | 'complete' | 'delete';

// A list selection belongs to the submitted form. A detail action belongs
// to the route, even if the form contains another (possibly temporary) ID.
export function projectIntent(view: string, action: string, fields: Record<string, string>, routeId?: string) {
  if (view !== 'projects' && view !== 'project') return;
  if (action === 'create' && view === 'projects')
    return { action, name: checkedProjectName(fields.name) } as const;
  if (action !== 'rename' && action !== 'complete' && action !== 'delete') return;
  const id = Number(view === 'projects' ? fields.id : routeId);
  if (!Number.isSafeInteger(id) || id <= 0) throw Error('Project not found');
  const { baseName, stateVersion } = fields;
  if (action === 'rename') return { action, id, baseName, name: checkedProjectName(fields.name) } as const;
  if (action === 'complete') return { action, id, stateVersion, completed: projectCompleted(fields.completed) } as const;
  return { action, id, stateVersion, baseName } as const;
}

export function checkProjectDeletion(
  expected: { stateVersion?: string; baseName?: string },
  current: { name: string; stateVersion?: number },
) {
  checkProjectCompletion(expected.stateVersion, current.stateVersion);
  if (expected.baseName !== undefined && expected.baseName !== current.name)
    throw Error('Project was renamed. Review the new name before deleting it.');
}
