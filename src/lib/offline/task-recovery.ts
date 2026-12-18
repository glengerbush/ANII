import { taskFields } from '../domain/task-edit';
import { projectMembershipBlock } from '../domain/rules';
import { flagOversize } from './outbox';
import { repairLinks } from './pending-links';
import { Plan, type Pending, type Replica, type Row } from './plan';

export const reviewAction = 'review_recovered_action';

// A failed create has no server Task yet. Preserve its public ID and the
// pending edits that target it. Only the rejected operation needs a new ID.
export function needsProject(p: Pending) {
  return (
    p.command.action.kind === 'createTask' &&
    !!p.command.action.project &&
    (p.problem === 'missing_projects' || p.problem === 'project_completed')
  );
}

// Rehoming rewrites the original creation in place. The Project must accept
// additions both at that position and after all later Pending changes.
export function projectChoices(atCreation: Plan, current: Plan) {
  const active = (p: Row) => !projectMembershipBlock(p.state);
  const available = new Set(atCreation.rows('projects').filter(active).map((p) => p.key));
  return current.rows('projects')
    .filter((p) => active(p) && available.has(p.key))
    .map((p) => ({ key: String(p.key), name: String(p.name) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function rehomeTask(p: Pending, key: string | undefined, choices: ReturnType<typeof projectChoices>) {
  if (key === undefined || (key && !choices.some((project) => project.key === key)))
    throw Error('Choose an active project or save without a project.');
  const action = p.command.action;
  if (key) action.project = key;
  else delete action.project;
}

export type Recovery = {
  item: Pending;
  edits: Set<string>;
  actions: Map<string, Pending>;
  contributors: Map<string, string>;
};

// Keep the original outbox intact until the user decides. A Task created on
// this device can also be missing from confirmed records while awaiting sync.
export function recoveries(state: Replica) {
  const creating = new Set(
    state.pending.filter((p) => p.command.action.kind === 'createTask').map((p) => p.command.action.publicId),
  );
  const groups = new Map<string, Recovery>();
  for (const p of state.pending) {
    const { action: a, operationId } = p.command;
    if (a.kind !== 'editTask' || state.records[a.publicId] || creating.has(a.publicId)) continue;
    let group = groups.get(a.publicId);
    if (!group) {
      const item: Pending = {
        ...p,
        problem: 'Task deleted on the server.',
        current: undefined,
        command: { ...p.command, action: { ...a, base: {}, changes: {} } },
      };
      group = { item, edits: new Set(), actions: new Map(), contributors: new Map() };
      groups.set(a.publicId, group);
    }
    const { item, edits, contributors } = group;
    const actor = p.command.actor;
    contributors.set(actor, state.records[actor]?.value?.name ?? p.person + ' (removed)');
    edits.add(operationId);
    const merged = item.command.action;
    merged.base = { ...a.base, ...merged.base };
    Object.assign(merged.changes, a.changes);
    // The last snapshot also contains unedited fields refreshed between saves.
    item.original = p.original;
    item.title = merged.changes.title ?? p.original.title;
  }
  if (groups.size) {
    for (const { item, contributors } of groups.values()) item.person = [...contributors.values()].join(', ');
    for (const related of state.pending) {
      const { command } = related;
      const a = command.action;
      if (a.kind !== 'change') continue;
      for (const key of [a.target, a.ref, a.old]) groups.get(key)?.actions.set(command.operationId, related);
    }
  }
  return groups;
}

export function recoveryVersion(group: Recovery) {
  return JSON.stringify([[...group.edits], [...group.actions.keys()], [...group.contributors]]);
}

function copyOf(group: Recovery, newId: string, text?: string): Pending {
  const { item } = group;
  const { changes } = item.command.action;
  const fields = { ...item.original, ...changes };
  if (text !== undefined) {
    if ('title' in changes) fields.title = text;
    else if ('details' in changes) fields.details = text;
  }
  const parsed = taskFields.safeParse(
    Object.fromEntries(Object.keys(taskFields.shape).map((k) => [k, fields[k]])),
  );
  if (!parsed.success) throw Error(parsed.error.issues[0].message);
  const { title, details, ...estimates } = parsed.data;
  const action = { kind: 'createTask', publicId: newId, title, details, estimates, queue: false };
  return {
    title,
    person: item.person,
    original: {},
    command: { ...item.command, day: item.reviewDay ?? item.command.day, action, operationId: newId, dependsOn: [] },
  };
}

// A new Task starts open, with no Schedule or relationships. Keep original
// preconditions and require review for destructive or position-sensitive work.
function canFollow(a: Row, current: Row, plan: Plan) {
  if (a.op === 'link' && a.on && plan.get('projects', a.ref).state !== 'active') return false;
  if (a.before !== JSON.stringify(current)) return false;
  return a.op === 'schedule' || a.op === 'queue' || a.op === 'link' || (a.op === 'dependency' && !a.old);
}

export function resolveRecovery(
  state: Replica,
  group: Recovery,
  choice: string,
  newId: string,
  text?: string,
  nextId?: () => string,
) {
  const { edits, item } = group;
  const key = item.command.action.publicId;
  if (choice === 'server') {
    state.pending = state.pending.filter((p) => !edits.has(p.command.operationId));
    repairLinks(state, new Map([...edits].map((id) => [id, undefined])));
    return;
  }
  if (choice !== 'copy') throw Error('Review the deleted Task before continuing.');
  const copy = copyOf(group, newId, text);
  flagOversize(state, copy);
  const plan = new Plan(state);
  const result: Pending[] = [];
  const replacements = new Map([...edits].map((id) => [id, newId]));
  const retargeted = new Set<string>();
  let inserted = false;
  for (const pending of state.pending) {
    const command = pending.command;
    const related = group.actions.has(command.operationId);
    if (!inserted && (related || edits.has(command.operationId))) {
      inserted = true;
      result.push(copy);
      plan.apply(copy.command);
    }
    if (edits.has(command.operationId)) continue;
    const p = { ...pending, command: { ...command } };
    if (related) {
      const action = { ...command.action };
      for (const field of ['target', 'ref', 'old']) if (action[field] === key) action[field] = newId;
      p.command.action = action;
      // An earlier failed attempt may have a durable receipt. Blocked commands
      // have no receipt and keep their IDs until the first successful replay.
      if (p.problem && nextId) {
        p.command.operationId = nextId();
        replacements.set(command.operationId, p.command.operationId);
      }
      retargeted.add(p.command.operationId);
      if (action.target === newId) p.title = copy.title;
      p.problem = reviewAction;
      p.current = undefined;
      try {
        p.current = plan.reviewValues(action, plan.person(command.actor), command.day);
        if ((!pending.problem || nextId) && canFollow(action, p.current, plan)) {
          plan.apply(p.command);
          delete p.problem;
          delete p.current;
        }
      } catch {
        // A missing Project or prerequisite must remain visible in review.
      }
    } else if (p.problem !== reviewAction) {
      try {
        plan.apply(p.command);
      } catch {
        /* Unrelated conflicts retain their own decision. */
      }
    }
    result.push(p);
  }
  state.pending = result;
  repairLinks(state, replacements, retargeted);
}
