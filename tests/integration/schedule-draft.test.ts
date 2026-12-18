import { afterEach, expect, test, vi } from 'vitest';
import { observeSchedule, scheduleJournal, writeSchedule } from '$lib/schedule-draft';
import { ScheduleEditor } from '$lib/schedule-editor.svelte';
import { checkSchedule } from '$lib/domain/plan-identity';

const actor = { id: 1, key: 'actor', name: 'A' };
const task = { id: -1, key: 'task', start_date: '2030-01-01', assignee_id: null, scheduleVersion: 3 };
const draft = { ...observeSchedule(task, actor), date: '2030-01-20', assignee: 'everyone' };

afterEach(() => vi.unstubAllGlobals());

function fallibleStorage() {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: vi.fn((key: string, value: string) => { values.set(key, value); }),
    removeItem: vi.fn((key: string) => { values.delete(key); }),
  };
  vi.stubGlobal('sessionStorage', storage);
  return storage;
}
function unavailable(): never { throw Error('Storage unavailable'); }

test('a recovered Schedule follows the public Task across first sync and retains its original version', () => {
  fallibleStorage();
  scheduleJournal('old', task.key).store(draft);
  expect(scheduleJournal('new', task.key).read()).toBeUndefined();
  const reopened = scheduleJournal('old', task.key);
  const current = { ...task, id: 42, scheduleVersion: 5 };
  const form = new FormData();
  writeSchedule(form, reopened.read()!, current, actor);
  expect(Object.fromEntries(form)).toMatchObject({
    taskId: '42', taskKey: task.key, actorKey: actor.key, profileId: '1', startDate: draft.date,
  });
  const base = String(form.get('scheduleBase'));
  expect(() => checkSchedule(base, task)).not.toThrow();
  expect(() => checkSchedule(base, current)).toThrow(/schedule changed/i);
  reopened.discard();
  expect(reopened.read()).toBeUndefined();
});

test('reused numeric IDs cannot authorize a Schedule write as another Profile or for another Task', () => {
  const form = new FormData();
  expect(() => writeSchedule(form, draft, task, { ...actor, key: 'replacement' })).toThrow(/profile changed/i);
  expect(() => writeSchedule(form, draft, { ...task, key: 'replacement' }, actor)).toThrow(/task changed/i);
  expect([...form]).toEqual([]);
});

test.each(['2030-02-01', draft.date])('a late Schedule receipt protects the newer revision for %s', date => {
  fallibleStorage();
  const first = scheduleJournal('plan', task.key);
  first.store(draft);
  const acknowledge = first.receipt();
  const next = scheduleJournal('plan', task.key);
  next.store({ ...next.read()!, date });
  acknowledge();
  first.discard();
  expect(scheduleJournal('plan', task.key).read()).toMatchObject({ ...draft, date });
  next.receipt()();
  expect(next.read()).toBeUndefined();
});

test.each(['discard', 'save'])('%s after a failed overwrite retires the previous durable Schedule', action => {
  const storage = fallibleStorage();
  const journal = scheduleJournal('plan', task.key);
  expect(journal.store(draft)).toBe(true);
  storage.setItem.mockImplementationOnce(unavailable);
  expect(journal.store({ ...draft, date: '2030-02-07' })).toBe(false);
  expect(action === 'discard' ? journal.discard() : journal.receipt()()).toBe(true);
  expect(scheduleJournal('plan', task.key).read()).toBeUndefined();
});

test('a failed Schedule discard keeps the revision available for retry', () => {
  const storage = fallibleStorage();
  const journal = scheduleJournal('plan', task.key);
  journal.store(draft);
  storage.removeItem.mockImplementationOnce(unavailable);
  expect(journal.discard()).toBe(false);
  expect(scheduleJournal('plan', task.key).read()).toMatchObject(draft);
  expect(journal.discard()).toBe(true);
  expect(scheduleJournal('plan', task.key).read()).toBeUndefined();
});

test('a confirmed Schedule stays retired on remount while cleanup is unavailable', () => {
  const storage = fallibleStorage();
  const journal = scheduleJournal('plan', task.key);
  journal.store(draft);
  storage.removeItem.mockImplementationOnce(unavailable).mockImplementationOnce(unavailable);
  const acknowledge = journal.receipt();
  expect(acknowledge()).toBe(false);
  const remounted = scheduleJournal('plan', task.key);
  expect(remounted.read()).toBeUndefined();
  expect(remounted.store(draft)).toBe(true);
  expect(acknowledge()).toBe(true);
  expect(scheduleJournal('plan', task.key).read()).toMatchObject(draft);
});

test('cleanup alone can retire a saved Schedule after storage recovers', () => {
  const storage = fallibleStorage();
  const journal = scheduleJournal('plan', task.key);
  journal.store(draft);
  storage.removeItem.mockImplementationOnce(unavailable);
  expect(journal.receipt()()).toBe(false);
  expect(journal.cleanupPending).toBe(true);
  expect(journal.retryCleanup()).toBe(true);
  expect(journal.cleanupPending).toBe(false);
  expect(scheduleJournal('plan', task.key).read()).toBeUndefined();
});

test('switching Profiles during a Task flush preserves the original author and blocks submission', async () => {
  fallibleStorage();
  let profile = actor;
  const editor = new ScheduleEditor('plan', task.key, () => task, () => profile);
  editor.open();
  editor.edit({ date: draft.date });
  const refresh = vi.fn();
  let allowed;
  await editor.save('/never', false, async () => {
    allowed = editor.canLeave();
    profile = { id: 2, key: 'other', name: 'B' };
    return true;
  }, refresh);
  expect(allowed).toBe(true);
  expect(refresh).not.toHaveBeenCalled();
  expect(editor.error).toBe('');
  expect(editor.locked).toBe(true);
  expect(editor.canLeave()).toBe(true);
  expect(editor.canLeave(true)).toBe(false);
  profile = actor;
  expect(editor.canLeave()).toBe(false);
  expect(editor.draft).toMatchObject(draft);
});

test('an unstored Schedule blocks navigation even after switching Profiles', () => {
  fallibleStorage().setItem.mockImplementation(unavailable);
  let profile = actor;
  const editor = new ScheduleEditor('plan', task.key, () => task, () => profile);
  editor.open();
  editor.edit({ date: draft.date });
  profile = { id: 2, key: 'other', name: 'B' };
  expect(editor.unsafe).toBe(true);
  expect(editor.canLeave()).toBe(false);
  editor.discard();
  expect(editor.canLeave()).toBe(true);
});

test('a remounted memory-only Schedule keeps the author, warning and previous revision to clean up', () => {
  const storage = fallibleStorage();
  const first = scheduleJournal('plan', task.key);
  first.store(draft);
  storage.setItem.mockImplementation(unavailable);
  expect(first.store({...draft, date:'2031-03-01'})).toBe(false);
  expect(scheduleJournal('restored', task.key).read()).toBeUndefined();
  const editor = new ScheduleEditor('plan', task.key, () => task, () => ({...actor, key:'other'}));
  editor.open();
  expect(editor.draft?.date).toBe('2031-03-01');
  expect(editor.locked).toBe(true);
  expect(editor.unsafe).toBe(true);
  expect(editor.canLeave()).toBe(false);
  editor.discard();
  expect(scheduleJournal('plan', task.key).read()).toBeUndefined();
});

test('a late Schedule confirmation cannot remove a newer memory-only edit', () => {
  const storage = fallibleStorage();
  storage.setItem.mockImplementationOnce(unavailable).mockImplementationOnce(unavailable);
  const first = scheduleJournal('plan', task.key);
  expect(first.store(draft)).toBe(false);
  const receipt = first.receipt();
  const next = scheduleJournal('plan', task.key);
  expect(next.store({...next.read()!, date:'2031-03-01'})).toBe(false);
  receipt();
  expect(scheduleJournal('plan', task.key).read()?.date).toBe('2031-03-01');
  expect(next.store(draft)).toBe(true);
  const remounted = scheduleJournal('plan', task.key);
  expect(remounted.read()).toMatchObject(draft);
  expect(remounted.memoryOnly).toBe(false);
  remounted.receipt()();
  expect(scheduleJournal('plan', task.key).read()).toBeUndefined();
});
