import { Chores } from '$lib/server/chores';
import { actions as projectActions } from '../../src/routes/projects/[id]/+page.server';
import { expect, test } from 'vitest';
import { device, fresh, next } from './offline-device';
import {
  createProfile,
  createTask,
  deleteProfile,
  getCompletedHistory,
  getTask,
  setTaskState,
  today,
  updateTask,
} from '$lib/server/repository';
import { executeTask } from '$lib/server/task-operations';
import { resolvePending, review } from '$lib/offline/commands';

test.each(['state', 'deleteTask'] as const)('a delayed %s cannot erase a newer Completion', (action) => {
  const db = fresh();
  const id = createTask({ title: 'Tickets' }, db);
  const peer = createProfile('Peer', db);
  setTaskState(id, 'completed', db, 1);
  const d = device(db);
  const shown = d.view('completed').tasks[0];
  expect(shown.stateVersion).toBe(1);
  const fields = {
    id: String(id),
    state: 'open',
    stateVersion: String(shown.stateVersion),
    taskKey: shown.key,
  };
  setTaskState(id, 'open', db, peer);
  setTaskState(id, 'completed', db, peer);
  d.sync();
  expect(() => d.save('completed', action, fields)).toThrow(/completion changed/i);
  d.expectClean();
  expect(() => executeTask(action, fields, { profileId: 1 }, db)).toThrow(/completion changed/i);
  expect(getCompletedHistory({}, db, peer)).toMatchObject([{ id }]);
});

test('Completion follows only state transitions, including local ones before upload', () => {
  const db = fresh();
  const id = createTask({ title: 'Tickets' }, db);
  const fields = { id: String(id), stateVersion: '0', state: 'completed' };
  updateTask(id, { details: 'Seat B' }, db);
  executeTask('state', fields, {}, db);
  const d = device(db);
  expect(getTask(id, db)?.stateVersion).toBe(1);
  d.save('completed', 'state', { ...fields, state: 'open', stateVersion: '1' });
  expect(() => d.save('backlog', 'state', fields)).toThrow(/completion changed/i);
  d.save('backlog', 'state', { ...fields, stateVersion: '2' });
  d.sync();
  d.expectClean();
  expect(getTask(id, db)).toMatchObject({ stateVersion: 3, state: 'completed', details: 'Seat B' });
});

test('a second missing Profile never redirects a Chore replacement', () => {
  const db = fresh();
  const ann = createProfile('Ann', db),
    ben = createProfile('Ben', db);
  createProfile('Chris', db);
  const d = device(db);
  d.save('chores', 'create', {
    title: 'Dishes',
    assigneeIds: JSON.stringify([ann, ben]),
    rule: JSON.stringify({
      startDate: today(db),
      frequency: 'daily',
      interval: 1,
      weekdays: [],
      months: [],
      monthDays: [],
    }),
  });
  deleteProfile(ben, 'Ben', db);
  d.sync();
  const [item] = review(d.state);
  expect(item.profileChoice!.message).toContain('Ben');
  const chris = item.profileChoice!.options.find((p) => p.name === 'Chris')!.key;
  deleteProfile(ann, 'Ann', db);
  d.sync();
  const pending = structuredClone(d.state.pending);
  expect(() => resolvePending(d.state, item.id, 'assignee', next(), chris, item.version)).toThrow(
    /review the latest/i,
  );
  expect(d.state.pending).toEqual(pending);
  const [current] = review(d.state);
  expect(current.profileChoice!.message).toContain('Ann');
  resolvePending(d.state, current.id, 'assignee', next(), 'remove', current.version);
  expect(review(d.state)[0].profileChoice!.message).toContain('Ben');
});

test('invalid Project and Chore inputs leave the local plan and pending work untouched', async () => {
  const db = fresh();
  const d = device(db);
  d.save('projects', 'create', { name: 'Trip' });
  d.sync();
  const project = d.view('projects').projects[0];
  d.save('project', 'complete', { completed: 'true' }, { id: String(project.id) });
  const rule = JSON.stringify({
    startDate: today(db),
    frequency: 'daily',
    interval: 1,
    weekdays: [],
    months: [],
    monthDays: [],
  });
  const input = { title: 'Dishes', rule, assigneeIds: '[1]' };
  d.save('chores', 'create', input);
  d.sync();
  d.expectClean();
  const chore = d.view('chores').chores[0];
  const occurrence = d.view('chores').dueChores[0];
  const invalidRequest = new Request('http://localhost/projects', { method: 'POST', body: new FormData() });
  expect(await projectActions.complete({request:invalidRequest,params:{id:String(project.id)}} as any)).toMatchObject({
    status: 400,
    data: { error: expect.stringMatching(/state/) },
  });
  expect(() => new Chores(db).create({ ...input, rule: JSON.parse(rule), assigneeIds: [1, 1] })).toThrow(
    /once/,
  );
  expect(() => d.save('project', 'complete', {}, { id: String(project.id) })).toThrow(/state/);
  expect(() => d.save('chores', 'active', { id: chore.id, revision: chore.revision, active: 'off' })).toThrow(
    /state/,
  );
  expect(() =>
    d.save('chores', 'choreComplete', { occurrenceId: occurrence.id, revision: occurrence.revision }),
  ).toThrow(/state/);
  expect(() => d.save('chores', 'create', { ...input, assigneeIds: '[1,1]' })).toThrow(/once/);
  expect(() => d.save('chores', 'create', { ...input, title: 'bad\0name' })).toThrow(/null characters/);
  d.expectClean();
  expect(d.view('projects').completedProjects).toHaveLength(1);
  expect(d.view('chores').chores).toHaveLength(1);
});
