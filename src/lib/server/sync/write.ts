import {
  compareTaskEdit,
  taskFields,
  taskObservation,
  taskPatch as fields,
  taskUpdate,
} from '$lib/domain/task-edit';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { projectNameSchema as name } from '$lib/domain/project-intent';
import { projectMembershipBlock } from '$lib/domain/rules';
import { validDate } from '$lib/calendar';
import {
  createProject,
  createTask,
  ProjectNameChanged,
  renameProject,
  today,
  updateTask,
  type Sqlite,
} from '../repository';
import { Chores } from '../chores';
import { Planning } from '../planning';
import { lookup, matches, readRows, status, type Identity } from './read';

import { change, changes, id, Review } from './changes';
export { id };
const date = z.string().refine(validDate);
const newProject = z.strictObject({ publicId: id, name });
const baseRevision = z.number().int().positive();
const actions = {
  createProject: newProject,
  createTask: z.strictObject({
    publicId: id,
    title: taskFields.shape.title,
    details: z.string().max(100_000).optional(),
    queue: z.boolean(),
    estimates: fields.omit({ title: true, details: true }).optional(),
    project: z.union([id, newProject]).optional(),
  }),
  renameProject: z.strictObject({ publicId: id, baseRevision, base: z.string(), name }),
  editTask: z.strictObject({ publicId: id, baseRevision, base: taskObservation, changes: fields }),
  completeTask: z.strictObject({ publicId: id, baseRevision, scheduleRevision: baseRevision.nullable() }),
  completeChore: z.strictObject({
    publicId: id,
    baseRevision,
    ruleRevision: z.number().int().nonnegative(),
    lastDueDate: date,
  }),
};
export const capabilities = [...Object.keys(actions), 'change'];
const command = z.strictObject({
  operationId: id,
  actor: id,
  sequence: z.number().int().positive(),
  day: date,
  dependsOn: z.array(id).max(50).default([]),
  action: z.union([
    changes,
    z.discriminatedUnion('kind', [
      actions.createProject.extend({ kind: z.literal('createProject') }),
      actions.createTask.extend({ kind: z.literal('createTask') }),
      actions.renameProject.extend({ kind: z.literal('renameProject') }),
      actions.editTask.extend({ kind: z.literal('editTask') }),
      actions.completeTask.extend({ kind: z.literal('completeTask') }),
      actions.completeChore.extend({ kind: z.literal('completeChore') }),
    ]),
  ]),
});
type Command = z.infer<typeof command>;
type RecordValue = ReturnType<typeof readRows>[number];
type Effect = { target: string; transitionId: number | null; caused: boolean; revision: number };
type Outcome =
  | { status: 'applied'; records: RecordValue[]; effect?: Effect }
  | {
      status: 'conflict' | 'rejected' | 'blocked';
      reason: string;
      current?: RecordValue | Record<string, unknown>;
    };
type Receipt = { digest: string; outcome: string };

class Conflict extends Error {
  constructor(
    reason: string,
    readonly current?: RecordValue | Record<string, unknown>,
  ) {
    super(reason);
  }
}
function record(db: Sqlite, publicId: string, kind: RecordValue['kind']) {
  const row = lookup(db, publicId);
  if (!row || row.deleted || row.kind !== kind) throw new Conflict('missing_' + kind);
  return readRows(db, [row])[0];
}

function bindCreated(db: Sqlite, kind: 'tasks' | 'projects' | 'chores', localId: number, publicId: string) {
  if (lookup(db, publicId)) throw new Conflict('id_taken');
  const result = db
    .prepare('UPDATE sync_records SET public_id=? WHERE kind=? AND source_key=? AND deleted=0')
    .run(publicId, kind, JSON.stringify([localId]));
  if (result.changes !== 1) throw new Error('Missing creation revision');
  return record(db, publicId, kind);
}

function checkName(db: Sqlite, name: string, except = -1) {
  if (db.prepare('SELECT 1 FROM projects WHERE id<>? AND name=? COLLATE NOCASE').get(except, name))
    throw new Conflict('project_name_taken');
}

function addProject(db: Sqlite, project: z.infer<typeof newProject>) {
  checkName(db, project.name);
  return bindCreated(db, 'projects', createProject(project.name, db), project.publicId);
}

function apply(db: Sqlite, { actor, day, action }: Command): RecordValue[] {
  if (day > today(db))
    throw new Review('Device date is ahead of the server. Check your clock and review this change.');
  const profileId = Number(record(db, actor, 'profiles').value!.id);
  switch (action.kind) {
    case 'change': {
      const created = change(db, action, profileId, day);
      return created ? [bindCreated(db, 'chores', created, action.target)] : [];
    }
    case 'createProject':
      return [addProject(db, action)];
    case 'createTask': {
      const records: RecordValue[] = [];
      let projectId: number | undefined;
      if (action.project) {
        const project =
          typeof action.project === 'string'
            ? record(db, action.project, 'projects')
            : addProject(db, action.project);
        if (projectMembershipBlock(String(project.value!.state)))
          throw new Conflict('project_completed', project);
        projectId = Number(project.value!.id);
        records.push(project);
      }
      const taskId = createTask(
        {
          title: action.title,
          details: action.details,
          projectId,
          duration: action.estimates?.duration_bucket,
          dueAt: action.estimates?.due_at,
          remainingEffortMinutes: action.estimates?.remaining_effort_minutes,
          leadTimeDays: action.estimates?.lead_time_days,
        },
        db,
        profileId,
      );
      if (action.queue) new Planning(db).schedule(taskId, { startDate: day, assigneeId: profileId });
      records.push(bindCreated(db, 'tasks', taskId, action.publicId));
      return records;
    }
    case 'completeTask': {
      const current = record(db, action.publicId, 'tasks');
      if (current.value!.state === 'completed') return [current];
      const taskId = Number(current.value!.id);
      const schedule = db
        .prepare(
          "SELECT revision FROM sync_records WHERE kind='task_schedules' AND source_key=? AND deleted=0",
        )
        .get(JSON.stringify([taskId])) as { revision: number } | undefined;
      if (
        current.value!.state !== 'open' ||
        current.revision !== action.baseRevision ||
        (schedule?.revision ?? null) !== action.scheduleRevision
      )
        throw new Conflict('changed_task', current);
      new Planning(db).setState(taskId, 'completed', profileId, day, today(db), null);
      return [record(db, action.publicId, 'tasks')];
    }
    case 'completeChore': {
      const current = record(db, action.publicId, 'chore_occurrences');
      const occurrence = current.value!;
      if (occurrence.completed_at) return [current];
      const rule = db.prepare('SELECT revision,active FROM chores WHERE id=?').get(occurrence.chore_id) as {
        revision: number;
        active: number;
      };
      if (
        !rule.active ||
        rule.revision !== action.ruleRevision ||
        current.revision !== action.baseRevision ||
        occurrence.last_due_date !== action.lastDueDate ||
        action.lastDueDate > day
      )
        throw new Conflict('changed_chore', current);
      // Complete through the observed date only. Newer materialized dates require review.
      new Chores(db).complete(
        Number(occurrence.id),
        Number(occurrence.revision),
        true,
        profileId,
        action.lastDueDate,
      );
      return [record(db, action.publicId, 'chore_occurrences')];
    }
    case 'renameProject': {
      const current = record(db, action.publicId, 'projects');
      if (action.baseRevision > current.revision) throw new Conflict('invalid_base', current);
      const projectId = Number(current.value!.id);
      checkName(db, action.name, projectId);
      try {
        renameProject(projectId, action.name, db, action.base);
      } catch (error) {
        if (error instanceof ProjectNameChanged) throw new Conflict('changed_name', current);
        throw error;
      }
      return [record(db, action.publicId, 'projects')];
    }
    case 'editTask': {
      const current = record(db, action.publicId, 'tasks');
      const { changes, base } = action;
      if (action.baseRevision > current.revision) throw new Conflict('invalid_base', current);
      if (current.value!.state === 'dropped') throw new Conflict('missing_tasks', current);
      const decision = compareTaskEdit(current.value!, base, changes);
      if (decision === 'unchanged') return [current];
      if (decision !== 'apply') throw new Conflict(decision, current);
      updateTask(Number(current.value!.id), taskUpdate(changes), db);
      return [record(db, action.publicId, 'tasks')];
    }
  }
}

// Only the domain event identifies the transition. An identical result may
// have been produced by a peer, including another device of the same actor.
function transition(db: Sqlite, action: Command['action']) {
  if (action.kind !== 'change') return;
  const filter = {
    state: "entity_type='task' AND event_type='state_changed'",
    deleteTask: "entity_type='task' AND event_type='state_changed'",
    projectState: "entity_type='project' AND event_type IN ('completed','reopened')",
    deleteProject: "entity_type='project' AND event_type IN ('completed','reopened')",
    check: "entity_type='chore' AND event_type IN ('completed','reopened')",
    schedule: "entity_type='task' AND event_type IN ('scheduled','unscheduled')",
    queue: "entity_type='task' AND event_type IN ('scheduled','unscheduled')",
  } as Record<string, string>;
  const predicate = filter[action.op];
  if (!predicate) return;
  const row = lookup(db, action.target);
  if (!row || row.deleted) return;
  const transitionId = db
    .prepare(`SELECT max(id) FROM events WHERE ${predicate} AND entity_id=?`)
    .pluck()
    .get(JSON.parse(row.source_key)[0]) as number | null;
  return { target: action.target, transitionId, revision: row.revision };
}

function applyWithReceipt(db: Sqlite, cmd: Command, receipt: (id: string) => Receipt | undefined): Outcome {
  const a = cmd.action;
  const before = transition(db, a);
  const prior = (id: string) => {
    const result = JSON.parse(receipt(id)?.outcome ?? 'null') as Outcome | null;
    return result?.status === 'applied' ? result : undefined;
  };
  if (a.kind === 'change') {
    if (a.effectOf) {
      const effect = prior(a.effectOf)?.effect;
      if (!effect?.caused || effect.target !== a.target || effect.transitionId !== before?.transitionId)
        throw new Review('Another device made this change. Review before reversing it.');
    }
    if (typeof a.guard === 'string') {
      const write = prior(a.guard);
      const revision =
        write?.effect?.target === a.target
          ? write.effect.revision
          : write?.records.find((r) => r.publicId === a.target)?.revision;
      if (!revision || revision !== before?.revision || write?.effect?.caused === false)
        throw new Review('The item changed after the earlier edit.');
    }
    // An older outbox may have relied on a provisional transition count
    // alone. Require a fresh observation before a destructive replay.
    if (!a.guard && ['deleteTask', 'deleteProject', 'state', 'projectState'].includes(a.op))
      throw new Review('Review the latest version before continuing.');
    if (a.op === 'check' && !a.on && !a.effectOf && typeof a.guard !== 'number' && cmd.dependsOn.length)
      throw new Review('Review the completed chore before undoing it.');
  }
  const records = apply(db, cmd);
  const after = before && transition(db, a);
  if (!before || !after) return { status: 'applied', records };
  return {
    status: 'applied',
    records,
    effect: { ...after, caused: before.transitionId !== after.transitionId },
  };
}

// Receipts must replay the exact original response, even after later edits.
// Keep existing JSON readable. Compress only large, compressible outcomes.
function packReceipt(outcome: Outcome) {
  const json = JSON.stringify(outcome);
  if (json.length < 4096) return json;
  const packed = 'z1:' + deflateRawSync(json, { level: 1 }).toString('base64');
  return packed.length < Buffer.byteLength(json) ? packed : json;
}

function accept(db: Sqlite, deviceId: string, cmd: Command): Outcome {
  // Schema parsing gives canonical field order and excludes unknown fields.
  const digest = createHash('sha256').update(JSON.stringify({ deviceId, cmd })).digest('hex');
  const readReceipt = db.prepare('SELECT digest,outcome FROM sync_receipts WHERE operation_id=?');
  const receipt = (id: string) => {
    const row = readReceipt.get(id) as Receipt | undefined;
    if (row?.outcome.startsWith('z1:'))
      row.outcome = inflateRawSync(Buffer.from(row.outcome.slice(3), 'base64')).toString('utf8');
    return row;
  };
  const previous = receipt(cmd.operationId);
  if (previous)
    return previous.digest === digest
      ? JSON.parse(previous.outcome)
      : { status: 'rejected', reason: 'id_reused' };
  if (cmd.dependsOn.some((id) => JSON.parse(receipt(id)?.outcome ?? '{}').status !== 'applied'))
    return { status: 'blocked', reason: 'prerequisite' };
  let outcome: Outcome;
  try {
    // A nested savepoint rolls back even a partially created project and label.
    outcome = db.transaction(() => applyWithReceipt(db, cmd, receipt))();
  } catch (error) {
    if (error instanceof Review)
      outcome = { status: 'conflict', reason: error.message, current: error.values };
    else if (!(error instanceof Conflict)) throw error;
    else outcome = { status: 'conflict', reason: error.message, current: error.current };
  }
  db.prepare('INSERT INTO sync_receipts(operation_id,digest,outcome) VALUES(?,?,?)').run(
    cmd.operationId,
    digest,
    packReceipt(outcome),
  );
  return outcome;
}

export function push(db: Sqlite, identity: Identity, deviceId: string, commands: unknown[]) {
  return db
    .transaction(() => {
      if (!matches(status(db), identity)) return { error: 'bootstrap_required' } as const;
      const results = commands.map((raw) => {
        const parsed = command.safeParse(raw);
        if (!parsed.success) {
          const key = z.object({ operationId: id }).safeParse(raw);
          return { ...key.data, status: 'rejected', reason: 'invalid_command' } as const;
        }
        return { operationId: parsed.data.operationId, ...accept(db, deviceId, parsed.data) };
      });
      return { results };
    })
    .immediate();
}
