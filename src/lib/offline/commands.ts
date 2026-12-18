import {
  checkPlan,
  checkSchedule,
  checkTask,
  ProfileChangedError,
  planId,
} from '../domain/plan-identity';
import { projectName } from './project-recovery';
import { bindPredecessors, prerequisites } from './pending-links';
import { assignees } from './profile-recovery';
import { flagOversize } from './outbox';
import { moveAnchor } from '../domain/placements';
import { checkCompletion, checkMove, taskIntent, taskOperation } from '../domain/task-intent';
import { taskDelta } from '../domain/task-edit';
import { project, required, temporary, type Command, type Pending, type Replica, type Row } from './plan';
import { projectMembershipBlock } from '../domain/rules';
import { validDate } from '../calendar';
import { checkProjectCompletion, checkProjectDeletion, projectIntent } from '../domain/project-intent';
import { choreInput, choreFlag } from '../domain/chores';

export { project };
export { review, resolvePending } from './pending-review';

function name(value: string) {
  const text = value?.trim();
  if (!text || text.length > 1000) throw Error('Enter a name of up to 1,000 characters.');
  return text;
}
function taskEdit(task: Row, f: Row): Row | null {
  const delta = taskDelta(f, task);
  return delta && { kind: 'editTask', publicId: task.key, baseRevision: task.rev, ...delta };
}
export type Input = {
  view: string;
  action: string;
  fields: Record<string, string>;
  query: Record<string, string>;
  day: string;
  ids: string[];
  profileId: number;
};

export function save(state: Replica, input: Input) {
  if (state.quarantine) throw Error('The server changed. Export your pending work before resetting.');
  const { view, action, fields: f, query: q, day, ids, profileId } = input;
  checkPlan(f.planId, planId(state.identity));
  if (f.planDate && f.planDate !== day) throw Error('The date changed. Refresh before saving.');
  if (f.profileId && Number(f.profileId) !== profileId) throw new ProfileChangedError();
  const operation = taskOperation(view, action);
  const intent = operation && taskIntent(operation, f);
  const mutation = projectIntent(view, action, f, q.id);
  const otherAction = mutation ||
    (['now', 'chores'].includes(view) && ['choreComplete', 'choreAssign'].includes(action)) ||
    (view === 'chores' && ['create', 'edit', 'active'].includes(action));
  if (!intent && !otherAction) throw Error('Unsupported action for this view.');
  const plan = project(state, day);
  const actor = plan.byId('profiles', profileId);
  if (f.actorKey !== undefined && f.actorKey !== actor.key) throw new ProfileChangedError();
  const person = (v: string) => (v === 'everyone' ? null : plan.byId('profiles', Number(v)).key);
  const next = () => required(ids.shift());
  function newKey(kind: string) {
    // Both clients supply spare random IDs. Reserve one for the command.
    while (ids.length > 1) {
      const key = next();
      if (plan.availableKey(kind, key)) return key;
    }
    throw Error('Could not choose a unique local ID. Try saving again.');
  }
  const byId = (kind: string, v: string) => plan.byId(kind, Number(v));
  function selectedTask() {
    if (!intent) throw Error('Choose a Task action.');
    const task = byId('tasks', intent.taskId);
    checkTask(f.taskKey, task.key);
    return task;
  }
  function enqueue(a: Row, original: Row = {}, label?: string) {
    const dependsOn = prerequisites(state.pending, a);
    if (a.kind === 'change') {
      bindPredecessors(state.pending, a, original);
      a.before = JSON.stringify(plan.observe(a, profileId, day));
    }
    const command: Command = {
      actor: actor.key,
      sequence: ++state.sequence,
      operationId: next(),
      day,
      action: a,
      dependsOn,
    };
    const title = label ?? original.title ?? original.name ?? a.name ?? a.title;
    const stored = { ...original };
    plan.apply(command);
    const pending: Pending = { command, title, person: actor.name, original: stored };
    if (a.kind === 'createTask' && a.title.includes('\0'))
      pending.problem = 'Remove null characters from the title.';
    if (['schedule', 'queue'].includes(a.op) && original.scheduleVersion !== stored.scheduleVersion)
      pending.changesSchedule = true;
    const owners = assignees(a);
    if (owners.length)
      pending.profileNames = Object.fromEntries(owners.map((key) => [key, plan.get('profiles', key).name]));
    flagOversize(state, pending);
    state.pending.push(pending);
  }
  const result: Row = { success: true };
  if (action === 'createProjectTag') {
    const task = selectedTask(),
      publicId = newKey('projects'),
      name = projectName(plan, f.projectName);
    enqueue({ kind: 'createProject', publicId, name });
    enqueue({ kind: 'change', op: 'link', target: task.key, on: true, ref: publicId }, task);
    result.project = { name, id: temporary(publicId) };
  } else if (mutation?.action === 'create') {
    enqueue({ kind: 'createProject', publicId: newKey('projects'), name: projectName(plan, mutation.name) });
  } else if (mutation) {
    const p = plan.byId('projects', mutation.id);
    if (mutation.action === 'delete') checkProjectDeletion(mutation, { name: p.name, stateVersion: p.stateVersion });
    if (mutation.action === 'complete') checkProjectCompletion(mutation.stateVersion, p.stateVersion);
    if (mutation.action === 'rename')
      enqueue(
        {
          kind: 'renameProject',
          publicId: p.key,
          base: mutation.baseName ?? p.name,
          baseRevision: p.rev,
          name: projectName(plan, mutation.name, p.id),
        },
        p,
      );
    else
      enqueue(
        {
          kind: 'change',
          op: mutation.action === 'delete' ? 'deleteProject' : 'projectState',
          target: p.key,
          ...(mutation.action === 'complete' ? { on: mutation.completed } : {}),
        },
        p,
      );
  } else if (action === 'choreComplete' || action === 'choreAssign') {
    const o = byId('chore_occurrences', f.occurrenceId),
      c = plan.byId('chores', o.chore_id);
    if (Number(f.revision) !== o.revision) throw Error('This occurrence changed. Refresh first.');
    enqueue(
      {
        kind: 'change',
        target: c.key,
        due: o.due_date,
        ...(action === 'choreComplete'
          ? { op: 'check', on: choreFlag(f.completed) }
          : { op: 'assignChore', owner: person(f.assigneeId) }),
      },
      o,
      c.title,
    );
  } else if (view === 'chores') {
    const c = action === 'create' ? null : f.choreKey ? plan.get('chores', f.choreKey) : byId('chores', f.id);
    if (c && c.revision !== Number(f.revision)) throw Error('This chore changed. Refresh first.');
    if (c && action === 'active')
      enqueue({ kind: 'change', op: 'active', target: c.key, on: choreFlag(f.active) }, c);
    else {
      let rule, assigneeIds;
      try {
        rule = JSON.parse(f.rule);
        assigneeIds = JSON.parse(f.assigneeIds);
      } catch { throw Error('Choose a valid schedule and assignment.'); }
      const parsed = choreInput.safeParse({title:f.title, notes:f.notes, rule, assigneeIds});
      if (!parsed.success) throw Error(parsed.error.issues[0].message);
      const input = parsed.data;
      enqueue(
        {
          kind: 'change',
          op: c ? 'editChore' : 'newChore',
          target: c?.key ?? newKey('chores'),
          title: input.title,
          notes: input.notes,
          rule: input.rule,
          people: input.assigneeIds.map(id => plan.byId('profiles', id).key),
        },
        c ?? {},
      );
    }
  } else if (action === 'create' || action === 'quickAdd') {
    const parent = view === 'project' ? byId('projects', q.id) : undefined;
    const blocked = parent && projectMembershipBlock(parent.state);
    if (blocked) throw Error(blocked);
    enqueue(
      {
        kind: 'createTask',
        publicId: newKey('tasks'),
        title: name(f.title),
        queue: action === 'quickAdd',
        project: parent?.key,
      },
      parent ? { project: parent.name } : {},
    );
  } else {
    const t = selectedTask();
    if (action === 'state' || action === 'deleteTask') checkCompletion(f.stateVersion, t.stateVersion);
    const target = t.key;
    const change = (op: string, values: Row = {}) => enqueue({ kind: 'change', op, target, ...values }, t);
    switch (action) {
      case 'edit': {
        const edit = taskEdit(t, f);
        if (edit) enqueue(edit, t);
        break;
      }
      case 'state':
        change('state', {
          on: intent!.completed,
          ...(intent!.completed && { profilesSeen: plan.rows('profiles').map((p) => p.key) }),
        });
        break;
      case 'deleteTask':
        change('deleteTask');
        break;
      case 'schedule':
      case 'unschedule': {
        const scheduleVersion = t.scheduleVersion ?? 0;
        checkSchedule(f.scheduleBase, { ...plan.schedule(t.id), scheduleVersion });
        const remove = action === 'unschedule' || f.assigneeId === 'none';
        if (!remove && t.state !== 'open') throw Error('Reopen this task before scheduling it.');
        const start = remove ? null : (f.startDate ?? plan.schedule(t.id)?.start_date) || day;
        if (start && !validDate(start)) throw Error('Choose a valid start date.');
        change('schedule', { start, owner: remove ? null : person(f.assigneeId) });
        break;
      }
      case 'remove':
      case 'plan':
        change('queue', { on: intent!.queued });
        result.plannedTaskId = t.id;
        break;
      case 'addProject':
      case 'removeProject':
        change('link', { ref: byId('projects', f.projectId).key, on: action === 'addProject' });
        break;
      case 'dependency':
      case 'removeDependency':
        change('dependency', {
          ref: byId('tasks', f.prerequisiteId).key,
          on: action === 'dependency',
          old: f.previousPrerequisiteId ? byId('tasks', f.previousPrerequisiteId).key : undefined,
        });
        break;
      case 'move':
      case 'section':
      case 'reorder': {
        if (view !== 'project') checkMove(intent!.moveVersion, plan.moveVersion(profileId, t.id));
        if (view !== 'now') {
          const move = { ref: byId('tasks', f.anchorId).key, edge: f.edge };
          if (view === 'project') {
            const p = byId('projects', q.id);
            const member = plan.projectGroup(p.id).find((row) => row.task_id === t.id);
            checkMove(intent!.moveVersion, member?.moveVersion ?? 0);
            change('projectMove', { ...move, project: p.key });
          } else {
            change('backlogMove', { ...move, group: f.group });
          }
          break;
        }
        const section =
          (action === 'reorder' ? undefined : f.section) ??
          (plan.placements(profileId, day).find((r) => r.task_id === t.id)?.focus_position != null
            ? 'focus'
            : 'also');
        if (action === 'move' && f.anchorId !== undefined) {
          change('nowMove', { section, edge: f.edge, ref: byId('tasks', f.anchorId).key });
          break;
        }
        const ids = plan.group({ op: 'nowMove', section }, profileId, day).map(r => r.task_id);
        const at = action === 'reorder'
          ? ids.indexOf(t.id) + (f.direction === 'up' ? -1 : 1)
          : action === 'section' ? ids.length : Number(f.position);
        const anchor = moveAnchor(ids, t.id, at);
        change('nowMove', {
          section, edge: anchor?.edge ?? 'after',
          ref: anchor ? plan.byId('tasks', anchor.anchorId).key : undefined,
        });
        break;
      }
      default:
        throw Error('Connect to the server to use this action.');
    }
  }
  return result;
}
