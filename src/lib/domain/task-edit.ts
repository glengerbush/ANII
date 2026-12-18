import { z } from 'zod';
import { validDate } from '../calendar';

export const draftFields = ['title', 'details', 'duration', 'dueAt', 'remainingHours', 'leadTimeDays'] as const;
export type TaskDraft = Record<(typeof draftFields)[number], string>;

export const maxHours = 8760;
export const maxLeadDays = 3650;
const effortError = `Remaining effort must be between 0 and ${maxHours} hours.`;
const leadError = `Remaining lead time must be a whole number between 0 and ${maxLeadDays} days.`;

// Sync and storage use whole minutes. Editor input must also be checked in
// hours before rounding, or a small negative value can round to zero.
export const effortEstimate = z
  .number()
  .int()
  .min(0)
  .max(maxHours * 60)
  .nullable();
export const leadEstimate = z.number().int().min(0).max(maxLeadDays);
export const taskFields = z.strictObject({
  title: z.string().trim().min(1, 'Title is required.').max(1000, 'Title must be at most 1000 characters.')
    .refine(title => !title.includes('\0'), 'Remove null characters from the title.'),
  details: z.string().max(100_000, 'Notes must be at most 100000 characters.'),
  duration_bucket: z.enum(['15m', '30m', '1h', '2h+'], { error: 'Choose a valid duration.' }).nullable(),
  due_at: z.string().refine(validDate, 'Choose a valid due date.').nullable(),
  remaining_effort_minutes: effortEstimate,
  lead_time_days: leadEstimate,
});
export const taskPatch = taskFields.partial();
const editorFields = taskPatch.required({ title: true });
// An observation is compared, never written. Older plans can contain titles
// longer than the current input limit and must still allow a correction.
export const taskObservation = taskPatch.extend({ title: z.string().optional() });
const observedEditor = editorFields.extend({ title: z.string() });
export function taskTitle(value: string) {
  const parsed = taskFields.shape.title.safeParse(value);
  if (!parsed.success) throw Error(parsed.error.issues[0].message);
  return parsed.data;
}
type TaskPatch = z.infer<typeof taskPatch>;

// Multipart forms submit CRLF while the textarea and JSON baseline use LF.
// Normalize editor values and comparisons, never the wire schemas above:
// receipt digests must remain stable when retrying older sync commands.
function editorValue(field: string, value: unknown) {
  if (typeof value !== 'string' || (field !== 'title' && field !== 'details')) return value;
  const text = value.replace(/\r\n?/g, '\n');
  return field === 'title' ? text.trim() : text;
}

function sameField(field: string, a: unknown, b: unknown) {
  return a === b || editorValue(field, a) === editorValue(field, b);
}

/** Title is required. Omitted fields retain their values. Explicit blanks clear them. */
export function parseTaskEdit(draft: Partial<TaskDraft>, observed = false): TaskPatch {
  const hours = draft.remainingHours?.trim();
  const effort = hours ? Number(hours) : null;
  if (effort !== null && (!Number.isFinite(effort) || effort < 0 || effort > maxHours)) throw Error(effortError);
  const parsed = (observed ? observedEditor : editorFields).safeParse({
    title: editorValue('title', draft.title ?? ''),
    ...(draft.details === undefined ? {} : { details: editorValue('details', draft.details) }),
    ...(draft.duration === undefined ? {} : { duration_bucket: draft.duration || null }),
    ...(draft.dueAt === undefined ? {} : { due_at: draft.dueAt || null }),
    ...(hours === undefined ? {} : { remaining_effort_minutes: effort === null ? null : Math.round(effort * 60) }),
    ...(draft.leadTimeDays === undefined ? {} : { lead_time_days: Number(draft.leadTimeDays) }),
  });
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw Error(first.path[0] === 'lead_time_days' ? leadError : first.message);
  }
  return parsed.data;
}

// Only compare edited fields against what the editor originally displayed.
// An intervening sync may already have changed other fields on the same Task.
export function taskDelta(draft: Partial<TaskDraft> & { editBase?: string }, current: Record<string, unknown>) {
  const original =
    draft.editBase === undefined ? current : { ...current, ...parseTaskEdit(JSON.parse(draft.editBase), true) };
  const changed = Object.entries(parseTaskEdit(draft)).filter(([k, v]) => !sameField(k, v, original[k]));
  if (!changed.length) return null;
  return {
    changes: Object.fromEntries(changed),
    base: Object.fromEntries(changed.map(([k]) => [k, original[k]])),
  };
}

// Both save paths compare only fields the user actually edited. An identical
// retry is already saved. Never apply a subset if any other field conflicts.
export function compareTaskEdit(current: Record<string, unknown>, base: TaskPatch, changes: TaskPatch) {
  const keys = Object.keys(changes) as (keyof TaskPatch)[];
  if (!keys.length || keys.some((key) => !Object.hasOwn(base, key))) return 'invalid_base';
  const changed = keys.filter((key) => !sameField(key, changes[key], current[key]));
  if (!changed.length) return 'unchanged';
  return changed.some((key) => !sameField(key, base[key], current[key])) ? 'changed_fields' : 'apply';
}

export function taskUpdate(values: TaskPatch) {
  return {
    title: values.title,
    details: values.details,
    duration: values.duration_bucket,
    dueAt: values.due_at,
    remainingEffortMinutes: values.remaining_effort_minutes,
    leadTimeDays: values.lead_time_days,
  };
}
