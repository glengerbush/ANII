import type { Pending, Replica, Row } from './plan';

type Role = 'author' | 'assignee';
type ProfileChoice = {
  role: Role;
  missing?: string;
  label: string;
  message: string;
  options: { key: string; name: string }[];
};

export function assignees(action: Row): string[] {
  return action.people ?? (action.owner ? [action.owner] : []);
}

function profileOptions(state: Replica, excluded: string[] = []) {
  return Object.values(state.records)
    .filter((r) => r.kind === 'profiles' && !excluded.includes(r.publicId))
    .map((r) => ({ key: r.publicId, name: String(r.value!.name) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

// Only offer a new operation after a confirmed failure. An unacknowledged
// operation may already have succeeded before its Profile disappeared.
export function profileChoice(
  state: Replica,
  item: Pending,
  contributors?: ReadonlyMap<string, string>,
): ProfileChoice | undefined {
  if (!item.problem) return;
  const { actor, action } = item.command;
  const author = !state.records[actor];
  if (contributors && (contributors.size > 1 || author))
    return {
      role: 'author',
      options: profileOptions(state),
      label: 'Choose creator',
      message: 'Task deleted on the server. Choose who to list as the creator of the new task.',
    };
  if (author)
    return {
      role: 'author',
      missing: actor,
      options: profileOptions(state),
      label: 'Submit as',
      message: 'The original Profile was deleted. Choose who should submit this as a new change.',
    };
  const owners = assignees(action);
  const missing = owners.find((key) => !state.records[key]);
  if (!missing) return;
  const options = profileOptions(state, action.people);
  const name = item.profileNames?.[missing] ?? 'The assignee';
  if (!action.people || owners.length === 1) options.push({ key: 'everyone', name: 'Everyone' });
  else options.push({ key: 'remove', name: 'Remove from rotation' });
  return {
    role: 'assignee',
    missing,
    options,
    label: 'Replace assignee',
    message: name + ' is no longer available. Choose how to update the assignment.',
  };
}

// A second Profile can disappear between displaying the review and
// confirming it. The same replacement may now refer to a different slot.
export function profileReviewVersion(version: string, choice?: ProfileChoice) {
  if (!choice) return version;
  return JSON.stringify([version, choice.role, choice.missing, choice.options]);
}

// Work on a copy. Keep the original preconditions, including the Schedule
// and Task revision. A change of author never confirms another conflict.
export function withProfile(item: Pending, choice: ProfileChoice, role: string, key?: string): Pending {
  const selected = choice.options.find((option) => option.key === key);
  if (!selected || role !== choice.role) throw Error('Review the available Profiles before continuing.');
  const command = { ...item.command, action: { ...item.command.action } };
  if (choice.role === 'author') {
    command.actor = selected.key;
    return { ...item, command, person: selected.name };
  }
  const action = command.action;
  if (action.people) {
    action.people = assignees(action).flatMap((value) =>
      value !== choice.missing
        ? [value]
        : ['remove', 'everyone'].includes(selected.key)
          ? []
          : [selected.key],
    );
  } else {
    action.owner = selected.key === 'everyone' ? null : selected.key;
  }
  return { ...item, command, profileNames: { ...item.profileNames, [selected.key]: selected.name } };
}
