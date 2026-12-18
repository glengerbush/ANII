import { checkedProjectName } from '../domain/project-intent';
import type { Pending, Replica, Row, Plan } from './plan';
import { repairLinks } from './pending-links';

function references(a: Row, key: string) {
  return a.project === key || a.publicId === key || a.target === key || (a.op === 'link' && a.ref === key);
}

export function relatedChanges(state: Replica, item: Pending) {
  return state.pending.filter((p) => p !== item && references(p.command.action, item.command.action.publicId));
}

// Discarding any failed creation also removes its pending links, even
// when the failure was clock skew or a missing Profile instead of a collision.
export function projectReviewVersion(state: Replica, item: Pending) {
  return (
    projectCollision(state, item)?.version ??
    JSON.stringify(relatedChanges(state, item).map((p) => p.command.operationId))
  );
}

// Mirror SQLite NOCASE. The name finds a candidate, never an automatic merge.
export const foldProjectName = (name: string) => name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

export function projectCollision(state: Replica, item: Pending) {
  const a = item.command.action;
  if (a.kind !== 'createProject' || item.problem !== 'project_name_taken') return;
  const match = Object.values(state.records).find(
    (r) => r.kind === 'projects' && r.value && foldProjectName(r.value.name) === foldProjectName(a.name),
  );
  const related = relatedChanges(state, item);
  const renames = related.filter((p) => p.command.action.kind === 'renameProject');
  const proposed = renames.at(-1)?.command.action.name ?? a.name;
  // Never redirect a local rename, removal, move, completion or deletion
  // onto someone else's Project. Rename the local Project to preserve them.
  const safe = related.every(
    ({ command: { action: x } }) => x.kind === 'createTask' || (x.op === 'link' && x.on),
  );
  const available =
    match?.value?.state === 'active' &&
    !state.pending.some((p) => references(p.command.action, match.publicId));
  const reuse = safe && available ? match.publicId : undefined;
  const version = JSON.stringify([
    a.publicId,
    match?.publicId,
    match?.revision,
    reuse,
    related.map((p) => p.command.operationId),
  ]);
  const message = renames.length
    ? 'Confirm the final name for this new project. This replaces its pending renames and keeps its tasks.'
    : !safe
      ? 'Rename this project to keep its pending changes separate from the existing project.'
      : reuse
        ? 'Choose the existing project for linked tasks, or enter a different name to keep the projects separate.'
        : 'This project name was taken. Review the name before trying again.';
  return {
    version,
    reuse,
    message,
    proposed,
    name: match?.value?.name as string | undefined,
    count: related.length,
  };
}

// The failed creation has a receipt. Its dependents have never applied.
// Preserve Task identity, edits and ordering while retiring the failed ID.
export function resolveProject(
  state: Replica,
  item: Pending,
  decision:
    | { choice: 'reuse'; key?: string }
    | { choice: 'server' }
    | { choice: 'mine'; name: string; operationId: string },
) {
  const { choice } = decision;
  const target = choice === 'reuse' ? decision.key : undefined;
  if (choice === 'reuse' && (!target || projectCollision(state, item)?.reuse !== target))
    throw Error('Review the available project before continuing.');
  const replacements = new Map<string, string | undefined>([
    [item.command.operationId, choice === 'mine' ? decision.operationId : undefined],
  ]);
  const kept: Pending[] = [];
  // No dependent rename has reached the server. The confirmed name is
  // authoritative for this new Project only. Keep every other precondition.
  if (choice === 'mine') {
    item.title = item.command.action.name = decision.name;
    item.command.operationId = decision.operationId;
    item.command.day = item.reviewDay ?? item.command.day;
    delete item.reviewDay;
    delete item.problem;
    delete item.current;
  }
  for (const row of state.pending) {
    if (row === item) {
      if (choice === 'mine') kept.push(item);
      continue;
    }
    const command = row.command;
    const a = command.action;
    if (choice === 'mine') {
      if (a.kind === 'renameProject' && a.publicId === item.command.action.publicId) {
        replacements.set(command.operationId, decision.operationId);
        continue;
      }
    } else if (references(a, item.command.action.publicId)) {
      if (a.kind === 'createTask') {
        if (target) a.project = target;
        else delete a.project;
      } else if (target) a.ref = target;
      else {
        replacements.set(command.operationId, undefined);
        continue;
      }
    }
    kept.push(row);
  }
  state.pending = kept;
  repairLinks(state, replacements);
}

export function projectName(plan: Plan, raw: string, id?: number) {
  const clean = checkedProjectName(raw);
  if (plan.rows('projects').some((p) => p.id !== id && foldProjectName(p.name) === foldProjectName(clean)))
    throw Error('A project with that name already exists. Check completed projects too.');
  return clean;
}
