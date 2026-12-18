import { flagOversize } from './outbox';
import type { Command, Pending, Replica, Row } from './plan';

// Each write waits for the previous write to its own target. Creating a
// member or changing a label also writes that Project's membership.
function recordWrite(latest: Map<string, string>, { action, operationId }: Command) {
  latest.set(action.target ?? action.publicId, operationId);
  const project = action.op === 'link' ? action.ref : action.kind === 'createTask' ? action.project : undefined;
  if (project) latest.set(project, operationId);
}

function heads(latest: Map<string, string>, action: Row) {
  const keys = [action.publicId ?? action.target, action.ref, action.project, action.old];
  const ids = new Set<string>();
  for (const key of keys) {
    const id = latest.get(key);
    if (id) ids.add(id);
  }
  return [...ids];
}

export function prerequisites(pending: Pending[], action: Row, until?: Pending) {
  const latest = new Map<string, string>();
  for (const item of pending) {
    if (item === until) break;
    recordWrite(latest, item.command);
  }
  return heads(latest, action);
}

// Keep content revisions distinct from transition provenance. An intervening
// title edit can advance the former without proving a completion was ours.
export function bindPredecessors(pending: Pending[], a: Row, original: Row) {
  delete a.effectOf;
  const guarded = ['state', 'projectState', 'deleteTask', 'deleteProject'].includes(a.op);
  // Queue up can advance a future Schedule and share it with Everyone.
  // Unqueue only dismisses for one day and never replaces a Schedule.
  const assigns = a.op === 'schedule' || (a.op === 'queue' && a.on);
  if (guarded) a.guard = original.rev;
  if (!guarded && !assigns && a.op !== 'check') return;
  for (const { command, changesSchedule } of pending) {
    const prior = command.action;
    if ((prior.target ?? prior.publicId) !== a.target) continue;
    const transition = prior.op === 'state' || prior.op === 'projectState';
    if (guarded && (transition || prior.kind !== 'change')) a.guard = command.operationId;
    if (
      (guarded && transition) ||
      (a.op === 'check' && prior.op === 'check' && prior.due === a.due) ||
      (assigns && changesSchedule)
    )
      a.effectOf = command.operationId;
  }
  // A definition edit can precede Undo without having caused the check-off.
  // Only a confirmed occurrence can supply its own revision as proof.
  if (a.op === 'check' && !a.on) {
    if (a.effectOf || !original.revision) delete a.guard;
    else a.guard = original.revision;
  }
}

// Recovery can fold multiple edits into one creation. Rebuild the affected
// dependencies in order so an intervening Schedule still blocks its successor.
// Proof is stricter: only an explicit replacement can inherit a reference.
// Keep proof of a discarded operation intact so the server requires review.
export function repairLinks(
  state: Replica,
  replacements: ReadonlyMap<string, string | undefined>,
  retargeted?: ReadonlySet<string>,
) {
  const latest = new Map<string, string>();
  for (const item of state.pending) {
    const { command } = item;
    const { action, dependsOn, operationId } = command;
    if (retargeted?.has(operationId) || dependsOn.some((id) => replacements.has(id))) {
      command.dependsOn = heads(latest, action);
      flagOversize(state, item);
    }
    for (const field of ['guard', 'effectOf']) {
      const replacement = replacements.get(action[field]);
      if (replacement) action[field] = replacement;
    }
    recordWrite(latest, command);
  }
}
