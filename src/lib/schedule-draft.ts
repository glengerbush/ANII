import { checkTask, ProfileChangedError, scheduleBase } from './domain/plan-identity';

export type ScheduleActor = { key: string; id: number; name: string };
type Task = {
  key: string;
  id: number;
  start_date: string | null;
  assignee_id: number | null;
  scheduleVersion?: number;
};

// The Schedule observed on open stays fixed until save or explicit discard.
// A first sync may change the numeric Task ID while the public key stays put.
export function observeSchedule(task: Task, actor: ScheduleActor) {
  return {
    taskKey: task.key,
    base: scheduleBase(task),
    actor: { key: actor.key, id: actor.id, name: actor.name },
  };
}

type Observation = ReturnType<typeof observeSchedule>;
export type ScheduleDraft = Observation & { date: string; assignee: string };

export function writeSchedule(form: FormData, draft: ScheduleDraft, task: Task, actor: ScheduleActor) {
  if (draft.actor.key !== actor.key || draft.actor.id !== actor.id) throw new ProfileChangedError();
  checkTask(draft.taskKey, task.key);
  form.set('actorKey', draft.actor.key);
  form.set('profileId', String(draft.actor.id));
  form.set('taskKey', draft.taskKey);
  form.set('taskId', String(task.id));
  form.set('scheduleBase', draft.base);
  form.set('assigneeId', draft.assignee);
  if (draft.assignee === 'none') form.delete('startDate');
  else form.set('startDate', draft.date);
}

// A confirmed write must not reopen as an unsaved draft if storage cleanup
// fails and a refresh remounts the editor. Retry only that revision in this tab.
const pendingCleanup = new Map<string, string>();
// An autosave refresh can remove the Task from its current list. Keep the
// latest failed write across same-tab remounts, still unsafe on page reload.
type Unstored = { draft: ScheduleDraft; previous: string | null };
const unstored = new Map<string, Unstored>();

// A Profile switch can move the Task to another list, remounting its editor.
// Keep the unsaved draft in this tab only and never attach it to a restored plan.
export function scheduleJournal(planId: string, taskKey: string) {
  const key = `anii:schedule-draft:v1:${planId}:${taskKey}`;
  let owned: string | null = null;
  let local: Unstored | undefined;
  function release(revision?: Unstored) {
    if (revision && revision === unstored.get(key)) unstored.delete(key);
    if (revision === local) local = undefined;
  }
  // A receipt belongs to one edit, even if another editor entered the same
  // date. Existing drafts without a revision can still be read and retired.
  function retire(revision: string | null) {
    try {
      if (revision !== null && sessionStorage.getItem(key) === revision) sessionStorage.removeItem(key);
      if (revision === owned) owned = null;
      if (revision === pendingCleanup.get(key)) pendingCleanup.delete(key);
      return true;
    } catch { return false; }
  }
  function retryCleanup() {
    const revision = pendingCleanup.get(key);
    return revision === undefined || retire(revision);
  }
  return {
    retryCleanup,
    get cleanupPending() { return pendingCleanup.has(key); },
    get memoryOnly() { return !!local; },
    get revision() { return local ?? owned; },
    read(): ScheduleDraft | undefined {
      local = unstored.get(key);
      if (local) {
        owned = local.previous;
        return local.draft;
      }
      if (!retryCleanup()) return;
      try {
        owned = sessionStorage.getItem(key);
        const value = JSON.parse(owned ?? 'null');
        if (value?.taskKey === taskKey && typeof value.base === 'string' &&
            typeof value.actor?.key === 'string' && Number.isSafeInteger(value.actor.id) &&
            typeof value.actor.name === 'string' && typeof value.date === 'string' &&
            typeof value.assignee === 'string') return value;
      } catch { /* Keep the in-memory draft when storage is unavailable. */ }
    },
    store(draft: ScheduleDraft) {
      try {
        const revision = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
        const serialized = JSON.stringify({ ...draft, revision });
        sessionStorage.setItem(key, serialized);
        // A failed overwrite leaves the last durable revision ours to retire.
        owned = serialized;
        release(local);
        pendingCleanup.delete(key);
        return true;
      } catch {
        local = { draft, previous: owned };
        unstored.set(key, local);
        return false;
      }
    },
    discard() {
      if (!retire(owned)) return false;
      release(local);
      return true;
    },
    receipt() {
      const submitted = owned;
      const submittedLocal = local;
      return () => {
        release(submittedLocal);
        if (retire(submitted)) return true;
        if (submitted !== null) pendingCleanup.set(key, submitted);
        return false;
      };
    },
  };
}
