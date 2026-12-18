import { createHash } from 'node:crypto';
import type { EmitActivity } from '$lib/ai-stream';
import { describeAiError, sanityCheck } from './ai';
import { database } from './db';
import { profileKey } from './profiles';
import {
  applySanityChoice, buildSanityContext, currentPlanId, getDueOutsidePlan, getNow,
  getSettings, getStartWarnings, today,
} from './repository';
import { status } from './sync/read';

const db = database.sqlite;

// Planning settings don't advance the sync cursor. Keep the priorities text
// out of forms, and ignore unrelated preferences such as theme and layout.
function planningSettingsKey() {
  const settings = getSettings(db);
  const facts = [
    Number(settings.daily_capacity_minutes ?? 480),
    Number(settings.deadline_buffer_days ?? 2),
    settings.current_priorities ?? '',
  ];
  return createHash('sha256').update(JSON.stringify(facts)).digest('hex');
}

// Capture proof before waiting for the model. A restored plan can reuse numeric IDs.
type ReviewedPlan = { tasks: {id: number}[]; startWarnings: ReturnType<typeof getStartWarnings> };
function reviewState(profileId: number, planDate: string, plan: ReviewedPlan = {
  tasks: getNow(planDate, db, profileId),
  startWarnings: getStartWarnings(planDate, db, profileId),
}) {
  const dueTasks = getDueOutsidePlan(planDate, db, profileId);
  const ids = new Set([...plan.tasks.map(t => t.id), ...dueTasks.map(t => t.id),
    ...plan.startWarnings.map(t => t.taskId)]);
  const rows = db.prepare(`SELECT j.value AS id, r.public_id AS taskKey,r.revision AS taskRevision
    FROM json_each(?) j JOIN sync_records r ON r.kind='tasks' AND r.source_key=json_array(j.value) AND r.deleted=0`)
    .all(JSON.stringify([...ids])) as {id:number;taskKey:string;taskRevision:number}[];
  const origin = {
    planId: currentPlanId(), planDate, profileId, actorKey: profileKey(profileId),
    planRevision: status(db).cursor, settingsKey: planningSettingsKey(),
    tasks: Object.fromEntries(rows.map(r => [r.id, r])),
  };
  return { origin, dueTasks, startWarnings: plan.startWarnings };
}

export async function checkNow(profileId: number, date: string, emit?: EmitActivity, signal?: AbortSignal) {
  const context = buildSanityContext(date, db, profileId, date);
  const result = { ...reviewState(profileId, date, context), checked: true };
  emit?.({ type: 'status', message: 'Deadline checks complete. Asking AI to review the plan…' });
  try {
    return { ...result, concerns: (await sanityCheck(context, emit, signal)).concerns };
  } catch (error) {
    return { ...result, concerns: [], offline: true, aiError: describeAiError(error).message };
  }
}

export function applyReviewedChoice(profileId: number, form: FormData) {
  return db.transaction(() => {
    const date = today(db);
    const taskId = Number(form.get('taskId'));
    if (form.get('planDate') !== date) throw Error('Your day changed. Run Check plan again.');
    if (form.get('profileId') !== String(profileId) || form.get('actorKey') !== profileKey(profileId))
      throw Error('The profile changed. Run Check plan again.');
    const row = db.prepare(`SELECT public_id,revision FROM sync_records WHERE kind='tasks'
      AND source_key=? AND deleted=0`).get(JSON.stringify([taskId])) as {public_id:string;revision:number}|undefined;
    if (form.get('planId') !== currentPlanId() || form.get('settingsKey') !== planningSettingsKey() ||
        !row || row.public_id !== form.get('taskKey') ||
        String(row.revision) !== form.get('taskRevision') || String(status(db).cursor) !== form.get('planRevision'))
      throw Error('The plan changed. Run Check plan again.');
    const choice = String(form.get('choice')) as Parameters<typeof applySanityChoice>[1];
    applySanityChoice(taskId, choice, date, db, profileId, date);
    // Only our own successful decision can advance the remaining suggestions.
    return {
      ...reviewState(profileId, date),
      concernResult: choice === 'Add' || choice === 'Start' ? 'Added to Queue.' :
        choice === 'Move' ? 'Removed from Now.' : 'Kept in Now.',
    };
  }).immediate();
}
