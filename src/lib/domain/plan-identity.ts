// Numeric IDs only have meaning within one copy of a plan.
export function planId(identity: { serverId: string; generation: string }) {
  return identity.serverId + '/' + identity.generation;
}

export function checkPlan(expected: string | undefined, current: string) {
  if (expected !== undefined && expected !== current) throw Error('The plan changed. Refresh before saving.');
}

export class ProfileChangedError extends Error {
  constructor() {
    super('The profile changed or was deleted. Reload before making changes.');
  }
}

export function checkTask(expected: string | undefined, current: string | undefined) {
  if (expected !== undefined && expected !== current) throw Error('The task changed. Refresh before saving.');
}

// The editor owns the Schedule it opened. Reading it again at submission
// would mistake an intervening sync for a deliberate replacement.
type Schedule = { start_date?: string | null; assignee_id?: number | null; scheduleVersion?: number };
export function scheduleBase(schedule?: Schedule) {
  return [schedule?.start_date ?? '', schedule?.assignee_id ?? '', schedule?.scheduleVersion ?? 0].join('/');
}
export function checkSchedule(expected: string | undefined, current?: Schedule) {
  // An unversioned editor can only prove the initial empty or first
  // scheduled state. Once changed, require a fresh versioned editor.
  if (expected?.split('/').length === 2) expected += '/' + Number(!expected.startsWith('/'));
  if (expected !== undefined && expected !== scheduleBase(current))
    throw Error('The schedule changed. Reopen the task to review the latest date and assignment.');
}

export function checkAssignment(owner: string | undefined, date: string | undefined) {
  if (!owner || (owner === 'none' && date))
    throw Error('Choose a profile or Everyone for this date, or remove the date first.');
}
