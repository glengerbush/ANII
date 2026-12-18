import {
  needsProject,
  projectChoices,
  rehomeTask,
  recoveries,
  type Recovery,
  recoveryVersion,
  resolveRecovery,
  reviewAction,
} from './task-recovery';
import { projectName, projectCollision, projectReviewVersion, relatedChanges, resolveProject } from './project-recovery';
import { bindPredecessors, prerequisites, repairLinks } from './pending-links';
import { profileChoice, profileReviewVersion, withProfile } from './profile-recovery';
import { blockedChanges, flagOversize, oversized } from './outbox';
import { Plan, project, required, type Pending, type Replica, type Row } from './plan';
import { taskFields, taskTitle } from '../domain/task-edit';
import { choreTitle } from '../domain/chores';

function checkedChoreTitle(value: string) {
  const parsed = choreTitle.safeParse(value);
  if (!parsed.success) throw Error(parsed.error.issues[0].message);
  return parsed.data;
}

// Both observation sources encode each dependency as task/prerequisite.
function dependencyKeys(edge: string) {
  return edge.split('/');
}

// Only fields containing public references can resolve to labels. A title,
// note or other literal can itself contain exactly the bytes of a public key.
const references = new Set(['ref', 'old', 'project', 'owner', 'assignee', 'person', 'people',
  'dismissed', 'labels', 'tasks', 'before', 'after']);
type Label = (key: string) => string | undefined;

function reviewVersion(p: Pending, state: Replica, destinations?: ReturnType<typeof projectChoices>) {
  // A renamed destination still has the same key. The person reviewed the
  // available labels as well as the original Project's failure.
  if (destinations) return JSON.stringify([p.current?.rev, destinations]);
  if (p.problem && p.command.action.kind === 'createProject') return projectReviewVersion(state, p);
  if (['state', 'deleteTask'].includes(p.command.action.op) && p.current) {
    // Task edits advance rev, but relationship and Schedule changes do not.
    const { rev, stateVersion, state, start, assignee, scheduleVersion, labels, dependencies } = p.current;
    return JSON.stringify([rev, stateVersion, state, start, assignee, scheduleVersion, labels, dependencies]);
  }
  if (['projectState', 'deleteProject'].includes(p.command.action.op))
    return JSON.stringify(p.current ?? null);
  const version = p.current?.rev ?? p.current ?? null;
  return JSON.stringify(version);
}

// Both rendering and approval use the same choices, labels, and effective
// day. A later pull can change any of them while the dialog stays open.
function decision(state: Replica, p: Pending, group?: Recovery, names = reviewNames(state), waiting = false) {
  const replacement = profileChoice(state, p, group?.contributors);
  const collision = !replacement ? projectCollision(state, p) : undefined;
  const destinations = !replacement && needsProject(p) ? replacementProjects(state, p) : undefined;
  const person: string = group ? p.person : state.records[p.command.actor]?.value?.name ?? p.person;
  const day = p.reviewDay ?? p.command.day;
  const affected = group ? [...group.actions.values()]
    : p.problem && p.command.action.kind === 'createProject' ? relatedChanges(state, p) : [];
  // Capture identities and labels exactly where display chooses them. Keep
  // presentation copy out of the approval, including for related actions.
  const labels = new Map<string, string | undefined>();
  const label = (key: string) => {
    const value = names.get(key) ?? (key && key === replacement?.missing ? 'Removed Profile' : undefined);
    labels.set(key, value);
    return value;
  };
  const shown = describe(p, label, { replacement, collision, destinations, person }, waiting);
  const related = affected.map(item => {
    const actor = state.records[item.command.actor]?.value?.name ?? item.person;
    const used = new Map<string, string | undefined>();
    describe(item, key => {
      const value = names.get(key);
      used.set(key, value);
      return value;
    }, { person: actor }, true);
    return { actor, names: [...used] };
  });
  const base = group ? recoveryVersion(group) : reviewVersion(p, state, destinations);
  const version = profileReviewVersion(JSON.stringify([base, person, day, [...labels], related]), replacement);
  return { replacement, collision, destinations, day, related, shown: { ...shown, version }, version };
}

function reviewNames(state: Replica) {
  const names = new Map<string, string>();
  for (const entry of Object.values(state.records)) {
    const name = entry.value?.name ?? entry.value?.title;
    if (name) names.set(entry.publicId, name);
  }
  for (const item of state.pending) {
    const a = item.command.action;
    for (const [key, name] of Object.entries(item.profileNames ?? {}))
      if (!names.has(key)) names.set(key, name + ' (removed)');
    if (a.kind === 'createTask' || a.kind === 'createProject' || a.op === 'newChore')
      names.set(a.publicId ?? a.target, item.title);
  }
  return names;
}

// Each deleted Task and the work that can follow it form one decision.
// Counting these entries never formats Notes or changes the upload queue.
function reviewEntries(state: Replica) {
  const groups = recoveries(state);
  const awaitingCopy = new Set([...groups.values()].flatMap((group) => [...group.actions.keys()]));
  return state.pending.flatMap((p) => {
    if (awaitingCopy.has(p.command.operationId)) return [];
    const group = groups.get(p.command.action.publicId);
    if (group && p.command.operationId !== group.item.command.operationId) return [];
    return [{ item: group?.item ?? p, group }];
  });
}

export function reviewCount(state: Replica) {
  return reviewEntries(state).filter(({ item }) => item.problem).length;
}

export function review(state: Replica) {
  const names = reviewNames(state);
  const blocked = blockedChanges(state);
  return reviewEntries(state).map(({ item, group }) => {
    const facts = decision(state, item, group, names, !item.problem && blocked.has(item.command.operationId));
    const { shown } = facts;
    if (item.reviewDay && shown.problem) shown.problem += ' Retry date ' + facts.day + '.';
    if (facts.related.length) {
      const labels = new Set<string>();
      for (const { actor, names } of facts.related) {
        labels.add(actor);
        for (const [, label] of names ?? []) if (label) labels.add(label);
      }
      if (group) shown.problem += ' Save as new carries over compatible pending actions. Others will need review.';
      if (labels.size) shown.problem += ' Related work · ' + [...labels].join(', ') + '.';
    }
    return { ...shown, canCopy: !!group };
  });
}
// If both title and notes changed, shortening the notes is the useful
// recovery action for an oversized edit. Keep the title in the patch.
function editingNotes(p: Pending) {
  const a = p.command.action;
  return (
    a.kind === 'editTask' && 'details' in a.changes && (p.problem === oversized || !('title' in a.changes))
  );
}
// Only advertise edits that resolution knows how to apply.
function reviewEdit(p: Pending) {
  const a = p.command.action;
  if (a.op === 'newChore' || a.op === 'editChore')
    return {
      value: a.title,
      apply: (text: string) => {
        p.title = a.title = checkedChoreTitle(text);
      },
    };
  if (a.kind === 'editTask' && editingNotes(p))
    return {
      value: a.changes.details,
      apply: (text: string) => {
        const notes = taskFields.shape.details.safeParse(text);
        if (!notes.success) throw Error(notes.error.issues[0].message);
        a.changes.details = notes.data;
      },
    };
  if (a.kind === 'editTask' && 'title' in a.changes)
    return {
      value: a.changes.title,
      apply: (text: string) => {
        a.changes.title = taskTitle(text);
      },
    };
  if (a.kind === 'createTask')
    return {
      value: a.title,
      apply: (text: string) => {
        p.title = a.title = taskTitle(text);
      },
    };
  if (a.kind === 'renameProject' || a.kind === 'createProject')
    return {
      value: a.name,
      apply: (text: string, plan: Plan) => {
        const id = a.kind === 'renameProject' ? plan.get('projects', a.publicId).id : undefined;
        a.name = projectName(plan, text, id);
        if (a.kind === 'createProject') p.title = a.name;
      },
    };
}
function moveReview(p: Pending, label: Label) {
  const action = p.command.action;
  const section = (value: string | null) =>
    value === 'focus' ? 'Focus' : value === 'also' ? 'Queue' : 'Outside Now';
  const position = (row: Row) => {
    if (row.inside === false) return 'Outside the list';
    const group = action.op === 'nowMove' ? section(row.section) : destination;
    if (row.before) return group + ' · after ' + (label(row.before) ?? 'a deleted task');
    if (row.after) return group + ' · before ' + (label(row.after) ?? 'a deleted task');
    return group;
  };
  const destination =
    action.op === 'projectMove'
      ? (label(action.project) ?? 'Project')
      : action.op === 'backlogMove'
        ? action.group === 'queued'
          ? 'Queued up'
          : 'Unqueued'
        : section(action.section);
  return {
    base: position(JSON.parse(action.before)),
    local: action.ref
      ? destination + ' · ' + action.edge + ' ' + (label(action.ref) ?? 'a deleted task')
      : 'Top of ' + destination,
    server: p.current ? position(p.current) : 'Unavailable',
  };
}

function replacementProjects(state: Replica, p: Pending) {
  const { day, operationId } = p.command;
  return projectChoices(project(state, day, operationId), project(state, day));
}

function describe(
  p: Pending,
  label: Label,
  facts: {
    replacement?: ReturnType<typeof profileChoice>;
    collision?: ReturnType<typeof projectCollision>;
    destinations?: ReturnType<typeof projectChoices>;
    person: string;
  },
  waiting: boolean,
) {
  const a = p.command.action;
  const text = (v: unknown, field = ''): string => {
    if (v === undefined) return 'Unavailable';
    if (v === null) return 'None';
    if (typeof v === 'string' && references.has(field) &&
        (a.kind === 'change' || (field === 'project' && v === a.project)))
      return label(v) ?? 'Unavailable';
    if (typeof v !== 'object') return String(v);
    if (Array.isArray(v)) return v.map(item => text(item, field)).join(', ') || 'None';
    return (
      Object.entries(v)
        .filter(
          ([key]) => !['rev', 'key', 'history', 'id', 'created_at', 'updated_at', 'blocked'].includes(key),
        )
        .map(([key, value]) => {
          if (key === 'dependencies' && a.op === 'deleteTask' && Array.isArray(value) && value.length) {
            const links = value.map(edge => {
              const [task, prerequisite] = dependencyKeys(edge);
              return (label(task) ?? 'Unavailable') + ' requires ' + (label(prerequisite) ?? 'Unavailable');
            });
            return 'dependencies · ' + links.join(', ');
          }
          const everyone =
            value === null &&
            (key === 'person' ||
              (key === 'owner' && (a.op === 'assignChore' || a.start)) ||
              (key === 'assignee' && v && 'start' in v && v.start));
          return (
            key.replaceAll('_', ' ') + ' · ' + (everyone ? 'Everyone' : text(value, key))
          );
        })
        .join('\n') || 'None'
    );
  };
  const { kind, op, publicId, target, before, guard, effectOf, baseRevision, profilesSeen, ...rest } = a;
  const { replacement, collision, destinations: projectOptions, person } = facts;
  const move =
    ['nowMove', 'projectMove', 'backlogMove'].includes(op) && p.problem ? moveReview(p, label) : undefined;
  let blocked: string | undefined = p.current?.blocked;
  if (p.problem && kind === 'renameProject' && !p.current)
    blocked = 'This project was deleted. Discard the rename to continue.';
  if (p.problem && kind === 'change' && !p.current && op !== 'newChore' && !replacement)
    blocked =
      op === 'dependency'
        ? 'This task or prerequisite is unavailable.'
        : op === 'link'
          ? 'This task or project is unavailable.'
          : op === 'queue'
            ? 'This task is unavailable. Discard this queue change to continue.'
            : 'This item is no longer available.';
  function reason() {
    if (replacement) return replacement.message;
    if (collision) return collision.message;
    if (projectOptions)
      return p.problem === 'project_completed'
        ? 'This project was completed. Choose where to save the task.'
        : 'This project is unavailable. Choose where to save the task.';
    if (p.problem === oversized)
      return 'Saved on this device. This change exceeds the 1 MB sync limit. Shorten it or export it before discarding.';
    if (blocked) return blocked;
    if (p.problem === reviewAction)
      return (
        'Review before applying to the recovered Task · ' +
        String(op)
          .replace(/([A-Z])/g, ' $1')
          .toLowerCase()
      );
    if (move) return 'Review the current position before moving this task.';
    if (p.problem && op === 'dependency') return 'Review the current prerequisites before retrying.';
    if (p.problem && op === 'queue') return 'Review the current assignment before retrying.';
    if (p.problem && op === 'link') return 'Review the project link before retrying.';
    return p.problem?.replaceAll('_', ' ');
  }
  return {
    title: (p.problem || waiting) && kind === 'change' ? label(target) ?? p.title : p.title,
    person,
    id: p.command.operationId,
    waiting,
    canRetry: !waiting && !blocked,
    profileChoice: replacement,
    problem: reason(),
    base: move?.base ?? text(a.base ?? (before ? JSON.parse(before) : p.original)),
    local:
      op === 'queue' && p.problem && p.current && !blocked
        ? a.on
          ? 'Queue up for ' +
            (p.current.start && p.current.assignee !== p.command.actor ? 'Everyone' : person)
          : 'Remove from ' + person + '’s queue for the day'
        : (move?.local ??
          text(
            projectOptions
              ? { title: a.title }
              : replacement && op
                ? { operation: op, ...rest }
                : (a.changes ?? rest),
          )),
    server: collision?.name ?? move?.server ?? text(p.current),
    collision,
    projectOptions,
    editable:
      projectOptions || replacement || blocked ? undefined : (collision?.proposed ?? reviewEdit(p)?.value),

    verb: op ?? kind,
  };
}
export function resolvePending(
  state: Replica,
  id: string,
  choice: string,
  newId: string,
  text?: string,
  version?: string,
  nextId?: () => string,
) {
  const p = required(state.pending.find((p) => p.command.operationId === id));
  const group = recoveries(state).get(p.command.action.publicId);
  if (state.quarantine) throw Error('Refresh sync status before resolving.');
  const { replacement, destinations, collision, day, version: currentVersion } =
    decision(state, group?.item ?? p, group);
  if ((version !== undefined || replacement || destinations) && version !== currentVersion) {
    if (destinations) throw Error('Review the latest choices and select an active project or save without one.');
    throw Error('The server changed again. Review the latest values before deciding.');
  }
  if (group && group.item.command.operationId === id) {
    if (replacement && choice !== 'server') {
      const item = withProfile(group.item, replacement, choice, text);
      return resolveRecovery(state, { ...group, item }, 'copy', newId, undefined, nextId);
    }
    return resolveRecovery(state, group, choice, newId, text, nextId);
  }
  const cmd = p.command,
    a = cmd.action;
  if (group || choice === 'copy' || !p.problem) throw Error('Refresh sync status before resolving.');
  if (a.kind === 'createProject') {
    if (choice === 'server') return resolveProject(state, p, { choice });
    if (collision && choice === 'reuse')
      return resolveProject(state, p, { choice, key: text });
    if (collision && choice === 'mine') {
      const finalName = projectName(project(state, cmd.day, id), text ?? collision.proposed);
      return resolveProject(state, p, { choice, name: finalName, operationId: newId });
    }
  }
  if (!replacement && choice !== 'server' && (destinations ? choice !== 'rehome' : choice !== 'mine'))
    throw Error('Choose a valid resolution for this change.');
  if (choice === 'server') state.pending = state.pending.filter((r) => r !== p);
  else if (replacement) {
    const updated = withProfile(p, replacement, choice, text);
    updated.command.operationId = newId;
    // Replacing a Profile is not consent to rebase a move or Chore edit.
    if (updated.reviewDay && updated.reviewDay < cmd.day) updated.command.day = updated.reviewDay;
    // An operation may reference multiple deleted Profiles. Resolve each
    // explicitly and leave related work blocked until all choices are made.
    if (!profileChoice(state, updated)) {
      delete updated.problem;
      delete updated.current;
      flagOversize(state, updated);
    }
    state.pending[state.pending.indexOf(p)] = updated;
  } else {
    const plan = project(state, day, id);
    const applyEdit = () => {
      if (choice === 'mine' && text !== undefined) reviewEdit(p)?.apply(text, plan);
    };
    if (destinations) {
      rehomeTask(p, text, destinations);
      cmd.dependsOn = prerequisites(state.pending, a, p);
    } else if (a.kind === 'editTask' || a.kind === 'renameProject') {
      const current = plan.get(a.kind === 'editTask' ? 'tasks' : 'projects', a.publicId);
      if (current.rev !== p.current?.rev) throw Error('This item changed again. Review its latest version.');
      applyEdit();
      a.baseRevision = current.rev;
      if (a.kind === 'editTask') {
        a.base = Object.fromEntries(Object.keys(a.changes).map((k) => [k, current[k]]));
      } else a.base = current.name;
    } else if (a.kind === 'change') {
      const actor = plan.person(cmd.actor);
      const current = plan.reviewValues(a, actor, day);
      if (current.blocked) throw Error(current.blocked);
      if (JSON.stringify(current) !== JSON.stringify(p.current))
        throw Error('Review the latest version before continuing.');
      applyEdit();
      a.before = JSON.stringify(plan.observe(a, actor, day));
      cmd.dependsOn = prerequisites(state.pending, a, p);
      bindPredecessors(state.pending.slice(0, state.pending.indexOf(p)), a,
        a.op === 'check' ? plan.occurrence(a) : current);
    } else applyEdit();
    cmd.day = day;
    delete p.reviewDay;
    cmd.operationId = newId;
    delete p.problem;
    delete p.current;
    flagOversize(state, p);
  }
  repairLinks(state, new Map([[id, choice === 'server' ? undefined : newId]]));
}
