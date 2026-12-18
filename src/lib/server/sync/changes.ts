import { z } from 'zod';
import { validDate } from '$lib/calendar';
import { checkedChoreDates, choreInput, choreRotation } from '$lib/domain/chores';
import {
  sameListMoveSource,
  inspectListMove,
  inspectNowMove,
  observe,
  type Row,
} from '$lib/domain/observation';
import { Chores } from '../chores';
import { Planning } from '../planning';
import {
  addDependency,
  addTaskProject,
  deleteProject,
  deleteTask,
  moveProjectTask,
  removeDependency,
  removeTaskProject,
  replaceDependency,
  setProjectCompleted,
  today,
  type Sqlite,
} from '../repository';
import { ConflictReads } from './conflict-reads';

export const id = z.string().regex(/^[0-9a-f]{32}$/);
const date = z.string().refine(validDate);
const intent = z.strictObject({
  kind: z.literal('change'),
  target: id,
  before: z.string(),
  guard: z.union([z.number().int().positive(), id]).optional(),
  effectOf: id.optional(),
});
const toggle = { on: z.boolean() };
const move = { ref: id, edge: z.enum(['before', 'after']) };
const chore = {
  title: choreInput.shape.title,
  notes: choreInput.shape.notes.unwrap(),
  rule: choreInput.shape.rule,
  people: choreRotation(id),
};
export const changes = z.discriminatedUnion('op', [
  intent.extend({ op: z.literal('deleteTask') }),
  intent.extend({ op: z.literal('deleteProject') }),
  intent.extend({ op: z.literal('projectState'), ...toggle }),
  intent.extend({ op: z.literal('state'), ...toggle, profilesSeen: z.array(id).optional() }),
  intent.extend({ op: z.literal('schedule'), start: date.nullable(), owner: id.nullable() }),
  intent.extend({ op: z.literal('queue'), ...toggle }),
  intent.extend({ op: z.literal('link'), ref: id, ...toggle }),
  intent.extend({ op: z.literal('dependency'), ref: id, old: id.optional(), ...toggle }),
  intent.extend({ op: z.literal('backlogMove'), group: z.enum(['queued', 'unqueued']), ...move }),
  intent.extend({ op: z.literal('projectMove'), project: id, ...move }),
  intent.extend({
    op: z.literal('nowMove'),
    section: z.enum(['focus', 'also']),
    edge: move.edge,
    ref: id.optional(),
  }),
  intent.extend({ op: z.literal('newChore'), ...chore }),
  intent.extend({ op: z.literal('editChore'), ...chore }),
  intent.extend({ op: z.literal('active'), ...toggle }),
  intent.extend({ op: z.literal('check'), due: date, ...toggle }),
  intent.extend({ op: z.literal('assignChore'), due: date, owner: id.nullable() }),
]);

// Domain actions run inside accept's savepoint. Inspect the same semantic values
// used to build the client's precondition, even for commands chained offline.
export class Review extends Error {
  constructor(
    reason: string,
    readonly values: Row = {},
  ) {
    super(reason);
  }
}
export function change(db: Sqlite, a: z.infer<typeof changes>, person: number, day: string) {
  const now = today(db);
  const planning = new Planning(db),
    chores = new Chores(db);
  const plan = new ConflictReads(db, planning, chores);
  let observed: Row = {};
  try {
    if (a.op === 'editChore' || a.op === 'active') {
      const c = plan.get('chores', a.target);
      if (a.op === 'active' && !!c.active === a.on) return;
      chores.prepareDefinition(c.id, c.turnVersion, day, JSON.parse(a.before));
    }
    if (a.op === 'check' || a.op === 'assignChore')
      chores.materializeThrough(plan.get('chores', a.target).id, day);
    const move = a.op === 'nowMove' ? inspectNowMove(plan, a, person, now) : undefined;
    const listMove =
      a.op === 'backlogMove' || a.op === 'projectMove' ? inspectListMove(plan, a, person, now) : undefined;
    observed = move?.original ?? listMove?.original ?? observe(plan, a, person, day);
    if (listMove?.blocked) throw Error(listMove.blocked);
    const task = (key = a.target) => plan.get('tasks', key);
    const project = (key = a.target) => plan.get('projects', key);
    const definition = () => plan.get('chores', a.target);
    // A dated dismissal is still meaningful after a peer completes the Task.
    if (a.op === 'queue' && !a.on && (day < now || task().state === 'completed'))
      return planning.hide(person, task().id, day, now);
    const unchanged = listMove
      ? sameListMoveSource(a.before, listMove.original)
      : JSON.stringify(observed) === a.before;
    // Identical transitions have already achieved the requested effect.
    if (a.op === 'state' && task().state === (a.on ? 'completed' : 'open')) return;
    if (a.op === 'projectState' && project().state === (a.on ? 'archived' : 'active')) return;
    if (a.op === 'schedule' && !unchanged) {
      if (observed.dismissed?.length)
        throw Error('A recipient hid this task for the day. Review before restoring it to their queue.');
      if (observed.start === a.start && observed.assignee === a.owner) return;
    }
    if ((a.op === 'link' || (a.op === 'dependency' && !a.old)) && observed.linked === a.on) return;
    if (a.op === 'check') {
      const row = plan.occurrence(a);
      if (!a.on && typeof a.guard === 'number' && a.guard !== row.revision)
        throw Error('Review the changed occurrence before undoing it.');
      return chores.replayCheck(row.id, row.revision, person, day, a.on, JSON.parse(a.before), observed, definition().boundary);
    }
    if (a.op === 'assignChore' && !unchanged) {
      const { active, rule, boundary } = definition();
      checkedChoreDates({ active, rule, boundary }, a.due, day, 'assign', JSON.parse(a.before), observed);
    } else if (!unchanged) throw Error('Changed on another device.');
    if (typeof a.guard === 'number') {
      const row = ['projectState', 'deleteProject'].includes(a.op) ? project() : task();
      if (row.rev !== a.guard) throw Error('The item changed since your last sync.');
    }
    if (move && a.op === 'nowMove') {
      if (move.blocked) throw Error(move.blocked);
      return planning.moveNow(person, task().id, a.section, move.position, now);
    }
    switch (a.op) {
      case 'deleteTask':
        deleteTask(task().id, db);
        break;
      case 'deleteProject':
        deleteProject(project().id, db);
        break;
      case 'projectState':
        setProjectCompleted(project().id, a.on, db, day);
        break;
      case 'state':
        planning.setState(task().id, a.on ? 'completed' : 'open', person, day, now, a.profilesSeen ?? null);
        break;
      case 'schedule':
        planning.assign(
          task().id,
          a.start ? (a.owner ? plan.person(a.owner) : null) : 'none',
          a.start ?? undefined,
          day,
        );
        break;
      case 'queue': {
        const t = task();
        if (!a.on) planning.hide(person, t.id, day);
        else planning.queue(person, t.id, { date: day, placementDate: now });
        break;
      }
      case 'link':
        (a.on ? addTaskProject : removeTaskProject)(task().id, project(a.ref).id, db);
        break;
      case 'dependency':
        if (!a.on) removeDependency(task().id, task(a.ref).id, db);
        else if (a.old) replaceDependency(task().id, task(a.old).id, task(a.ref).id, db);
        else addDependency(task().id, task(a.ref).id, db);
        break;
      case 'backlogMove':
        planning.moveBacklog(person, task().id, task(a.ref).id, a.edge, a.group, now);
        break;
      case 'projectMove':
        moveProjectTask(project(a.project).id, task().id, task(a.ref).id, a.edge, db);
        break;
      case 'newChore':
      case 'editChore': {
        const input = {
          title: a.title,
          notes: a.notes,
          rule: a.rule,
          assigneeIds: a.people.map((p) => plan.person(p)),
        };
        if (a.op === 'editChore') chores.edit(definition().id, definition().revision, input, day);
        else return chores.create(input, day);
        break;
      }
      case 'active':
        chores.setActive(definition().id, definition().revision, a.on, day);
        break;
      case 'assignChore': {
        const row = plan.occurrence(a);
        chores.assign(row.id, row.revision, a.owner ? plan.person(a.owner) : null, person, day);
        break;
      }
    }
  } catch (error) {
    if (!(error instanceof Error) || 'code' in error) throw error;
    throw new Review(error.message, observed);
  }
}
