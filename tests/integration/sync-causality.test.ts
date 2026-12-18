import { expect, test } from 'vitest';
import { shiftDate } from '$lib/calendar';
import { scheduleBase } from '$lib/domain/plan-identity';
import { resolvePending, review } from '$lib/offline/commands';
import { outgoing } from '$lib/offline/engine';
import { Chores } from '$lib/server/chores';
import { Planning } from '$lib/server/planning';
import {
  createProfile,
  createProject,
  createTask,
  getBacklog,
  getProject,
  getProjectTasks,
  getTask,
  today,
  updateTask,
  type Sqlite,
} from '$lib/server/repository';
import { push } from '$lib/server/sync/write';
import { executeTask } from '$lib/server/task-operations';
import { device, fresh, next } from './offline-device';

function loseReply(db: Sqlite, client: ReturnType<typeof device>, limit = 50) {
  const sent = outgoing(client.state)!;
  const response = push(db, sent.identity, sent.deviceId, sent.commands.slice(0, limit));
  if ('error' in response) throw Error(response.error);
  client.restart();
  return response.results;
}

test.each(['undo', 'delete'])('a peer completion cannot authorize Task %s, even after a lost reply', (op) => {
  const db = fresh(),
    id = createTask({ title: 'Pack' }, db),
    local = device(db),
    peer = device(db);
  local.save('backlog', 'state', { id, state: 'completed' });
  if (op === 'undo') local.save('completed', 'state', { id, state: 'open' });
  else local.save('completed', 'deleteTask', { id });
  peer.save('backlog', 'state', { id, state: 'completed' });
  peer.sync();
  const results = loseReply(db, local);
  expect(results).toMatchObject([
    { status: 'applied', effect: { caused: false, transitionId: expect.any(Number) } },
    { status: 'conflict' },
  ]);
  local.sync();
  expect(getTask(id, db)?.state).toBe('completed');
  expect(review(local.state)[0].problem).toBeTruthy();
});

test('an acknowledged local completion authorizes its undo across batches', () => {
  const db = fresh(),
    id = createTask({ title: 'Pack' }, db),
    local = device(db),
    peer = device(db);
  local.save('backlog', 'state', { id, state: 'completed' });
  local.save('completed', 'state', { id, state: 'open' });
  const [result] = loseReply(db, local, 1);
  expect(result).toMatchObject({ status: 'applied', effect: { caused: true } });
  peer.save('backlog', 'state', { id, state: 'completed' });
  peer.sync();
  local.sync();
  local.expectClean();
  expect(getTask(id, db)?.state).toBe('open');
});

test.each([true, false])('Project deletion requires the local transition, peer first %s', (peerFirst) => {
  const db = fresh(),
    id = createProject('Home', db),
    local = device(db),
    peer = device(db);
  local.save('projects', 'complete', { id, completed: true });
  local.save('projects', 'delete', { id });
  if (peerFirst) {
    peer.save('projects', 'complete', { id, completed: true });
    peer.sync();
  }
  local.sync();
  if (peerFirst) {
    expect(getProject(id, db)?.state).toBe('archived');
    expect(review(local.state)[0].problem).toBeTruthy();
  } else {
    local.expectClean();
    expect(getProject(id, db)).toBeUndefined();
  }
});

test.each([true, false])('Chore undo preserves the correct rotation, peer first %s', (peerFirst) => {
  const db = fresh(),
    partner = createProfile('Sam', db),
    chores = new Chores(db);
  chores.create({
    title: 'Dishes',
    assigneeIds: [1, partner],
    rule: { frequency: 'daily', startDate: today(db), interval: 1, weekdays: [], monthDays: [], months: [] },
  });
  const local = device(db),
    peer = device(db),
    row = local.view('chores').dueChores[0];
  const fields = { occurrenceId: row.id, revision: row.revision, completed: true };
  local.save('chores', 'choreComplete', fields);
  local.save('chores', 'choreComplete', { ...fields, revision: row.revision + 1, completed: false });
  if (peerFirst) {
    peer.save('chores', 'choreComplete', fields, {}, partner);
    peer.sync();
  }
  loseReply(db, local);
  local.sync();
  expect(chores.view().completedChores).toHaveLength(Number(peerFirst));
  expect(chores.due(null, shiftDate(today(db), 1))[0].assignee_id).toBe(peerFirst ? partner : 1);
});

test.each(['deleteTask', 'state'])('blocked %s keeps confirmed Task visible and draft in review', (op) => {
  const db = fresh(),
    id = createTask({ title: 'Old' }, db),
    local = device(db);
  local.save('backlog', 'edit', { id, title: 'Mine' });
  local.save('backlog', op, { id, state: 'completed' });
  updateTask(id, { title: 'Server' }, db);
  local.sync();
  local.restart();
  expect(local.view('backlog').tasks).toMatchObject([{ id, title: 'Server', state: 'open' }]);
  expect(review(local.state)).toMatchObject([{ editable: 'Mine' }, { waiting: true, canRetry: false }]);
  expect(outgoing(local.state)).toBeNull();
});

test('a blocked Project link retains its position ahead of the next addition', () => {
  const db = fresh(), projectId = createProject('House', db);
  const taskId = createTask({ title: 'First' }, db);
  const local = device(db);
  local.save('backlog', 'edit', { id: taskId, title: 'Mine' });
  local.save('backlog', 'addProject', { taskId, projectId });
  local.save('project', 'create', { title: 'Second' }, { id: projectId });
  updateTask(taskId, { title: 'Server' }, db);
  local.sync();
  local.restart();
  const [conflict] = review(local.state);
  resolvePending(local.state, conflict.id, 'server', next(), undefined, conflict.version);
  local.sync();
  local.expectClean();
  expect(getProjectTasks(projectId, db).map(t => t.title)).toEqual(['Server', 'Second']);
});

test('only the affected Project waits for a blocked link', () => {
  const db = fresh(),
    projectId = createProject('Home', db),
    other = createProject('Work', db);
  const id = createTask({ title: 'Old' }, db),
    local = device(db);
  local.save('backlog', 'edit', { id, title: 'Mine' });
  local.save('backlog', 'addProject', { taskId: id, projectId });
  for (const project of [projectId, other])
    local.save('projects', 'complete', { id: project, completed: true });
  updateTask(id, { title: 'Server' }, db);
  local.sync();
  expect(getProject(other, db)?.state).toBe('archived');
  expect(getProject(projectId, db)?.state).toBe('active');
  expect(review(local.state).at(-1)?.waiting).toBe(true);
  resolvePending(local.state, review(local.state)[0].id, 'server', next());
  local.sync();
  local.expectClean();
  expect(getTask(id, db)?.project_ids).toEqual([projectId]);
  expect(getProject(projectId, db)?.state).toBe('archived');
});

test.each([true, false])('Schedule version survives removal and an intervening sync %s', (refresh) => {
  const db = fresh(),
    id = createTask({ title: 'Pack' }, db),
    planning = new Planning(db);
  planning.assign(id, 1);
  const local = device(db),
    fields = { taskId: String(id), assigneeId: 'everyone', scheduleBase: scheduleBase(getTask(id, db)) };
  if (!refresh) local.save('calendar', 'schedule', fields);
  planning.assign(id, 'none');
  planning.assign(id, 1);
  expect(() => executeTask('schedule', fields, { profileId: 1 }, db)).toThrow(/schedule changed/i);
  local.sync();
  if (refresh) expect(() => local.save('calendar', 'schedule', fields)).toThrow(/schedule changed/i);
  else expect(review(local.state)[0].problem).toBeTruthy();
  expect(getTask(id, db)?.assignee_id).toBe(1);
});

test.each([true, false])('chained Schedule change requires the first effect, peer first %s', (peerFirst) => {
  const db = fresh(),
    taskId = createTask({ title: 'Pack' }, db),
    local = device(db);
  local.save('calendar', 'schedule', { taskId, assigneeId: 1 });
  local.save('calendar', 'schedule', { taskId, assigneeId: 'everyone' });
  if (peerFirst) new Planning(db).assign(taskId, 1);
  loseReply(db, local);
  local.sync();
  expect(getTask(taskId, db)?.assignee_id).toBe(peerFirst ? 1 : null);
  expect(local.state.pending).toHaveLength(Number(peerFirst));
});

test.each([true, false])('reattachment retains move history, sync while detached %s', (sync) => {
  const db = fresh(),
    projectId = createProject('Trip', db);
  const taskId = createTask({ title: 'Pack', projectId }, db),
    anchorId = createTask({ title: 'Fly', projectId }, db);
  let local = device(db);
  const move = (moveVersion: number) =>
    local.save('project', 'move', { taskId, anchorId, edge: 'before', moveVersion }, { id: projectId });
  move(0);
  local.sync();
  local.save('backlog', 'removeProject', { taskId, projectId });
  if (sync) {
    local.sync();
    local = device(db);
  }
  local.save('backlog', 'addProject', { taskId, projectId });
  expect(() => move(0)).toThrow(/moved/);
  move(1);
  local.sync();
  local.expectClean();
  expect(local.view('project', { id: projectId }).tasks[0].id).toBe(taskId);
});

test('invalid title stays editable while an independent Task syncs exactly once', () => {
  const db = fresh(),
    local = device(db);
  local.save('backlog', 'create', { title: '\0draft' });
  local.save('backlog', 'create', { title: 'Other' });
  loseReply(db, local);
  local.sync();
  const [item] = review(local.state);
  expect(item.editable).toBe('\0draft');
  expect(getBacklog({}, db)).toMatchObject([{ title: 'Other' }]);
  resolvePending(local.state, item.id, 'mine', next(), 'Fixed', item.version);
  local.sync();
  local.expectClean();
  expect(
    getBacklog({}, db)
      .map((t) => t.title)
      .sort(),
  ).toEqual(['Fixed', 'Other']);
});

test('an unproven undo stays out of the projection across the upload boundary', () => {
  const db = fresh(),
    id = createTask({ title: 'Ship' }, db),
    local = device(db),
    peer = device(db);
  for (let i = 0; i < 49; i++) local.save('projects', 'create', { name: 'P' + i });
  local.save('backlog', 'state', { id, state: 'completed' });
  local.save('completed', 'state', { id, state: 'open' });
  peer.save('backlog', 'state', { id, state: 'completed' });
  peer.sync();
  local.sync();
  expect(local.view('completed').tasks).toMatchObject([{ id }]);
  expect(outgoing(local.state)).toBeNull();
  const [item] = review(local.state);
  resolvePending(local.state, item.id, 'mine', next(), undefined, item.version);
  local.sync();
  local.expectClean();
  expect(getTask(id, db)?.state).toBe('open');
});

test('old commands with bad titles reject independently and unexpected SQL errors propagate', () => {
  const db = fresh(),
    local = device(db);
  local.save('backlog', 'create', { title: 'Malformed' });
  local.save('backlog', 'create', { title: 'Other' });
  local.state.pending[0].command.action.title = '\0draft';
  expect(loseReply(db, local)).toMatchObject([{ status: 'rejected' }, { status: 'applied' }]);
  local.sync();
  expect(getBacklog({}, db)).toMatchObject([{ title: 'Other' }]);
  expect(review(local.state)[0].editable).toBe('\0draft');
  db.exec(
    "CREATE TRIGGER simulate_failure BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT,'database fault'); END",
  );
  local.save('backlog', 'create', { title: 'Another' });
  expect(() => local.sync()).toThrow();
  expect(local.state.pending).toHaveLength(2);
});

test('the observed legacy title can be corrected on a disconnected device', () => {
  const db = fresh(),
    id = createTask({ title: 'Old' }, db),
    title = 'x'.repeat(1001);
  db.prepare('UPDATE tasks SET title=? WHERE id=?').run(title, id);
  const local = device(db);
  local.save('backlog', 'edit', { id, title: 'Fixed', editBase: JSON.stringify({ title }) });
  local.sync();
  local.expectClean();
  expect(getTask(id, db)?.title).toBe('Fixed');
});

test.each(['mine', 'server'])('a peer assigned then dismissed the same Task · %s', choice => {
  const db = fresh(), planning = new Planning(db);
  const partner = createProfile('Sam', db);
  const taskId = createTask({ title: 'Chalk' }, db);
  const local = device(db);
  local.save('calendar', 'schedule', { taskId, assigneeId: 'everyone' });
  planning.assign(taskId, null);
  planning.hide(partner, taskId);
  local.sync();
  local.restart();
  expect(planning.view(partner).now).toHaveLength(0);
  const [conflict] = review(local.state);
  expect(conflict.problem).toMatch(/hid this task/);
  expect(conflict.server).toContain('Sam');
  resolvePending(local.state, conflict.id, choice, next(), undefined, conflict.version);
  local.sync();
  local.expectClean();
  expect(planning.view(partner).now).toHaveLength(choice === 'mine' ? 1 : 0);
  expect(planning.view(1).now).toHaveLength(1);
});

test('an identical assignment can converge and a later dismissal still holds', () => {
  const db = fresh(), planning = new Planning(db);
  const taskId = createTask({ title: 'Chalk' }, db);
  const local = device(db);
  local.save('calendar', 'schedule', { taskId, assigneeId: 1 });
  planning.assign(taskId, 1);
  local.sync();
  local.expectClean();
  local.save('calendar', 'schedule', { taskId, assigneeId: 1 });
  planning.hide(1, taskId);
  local.sync();
  expect(review(local.state)[0].problem).toMatch(/hid this task/);
  expect(planning.view(1).now).toHaveLength(0);
});

test.each([true, false])('Queue up can advance only its own pending Schedule, peer first %s', (peerFirst) => {
  const db = fresh();
  const sam = createProfile('Sam', db);
  const taskId = createTask({ title: 'Ship' }, db);
  const tomorrow = shiftDate(today(db), 1);
  const local = device(db);
  local.save('calendar', 'schedule', { taskId, assigneeId: sam, startDate: tomorrow });
  local.save('backlog', 'plan', { taskId, planned: true });
  if (peerFirst) new Planning(db).assign(taskId, sam, tomorrow);
  loseReply(db, local);
  local.restart();
  local.sync();
  if (peerFirst) {
    expect(getTask(taskId, db)).toMatchObject({ assignee_id: sam, start_date: tomorrow });
    const [item] = review(local.state);
    expect(item).toMatchObject({ verb: 'queue', canRetry: true, local: 'Queue up for Everyone' });
    resolvePending(local.state, item.id, 'mine', next(), undefined, item.version);
    local.sync();
  }
  local.expectClean();
  expect(getTask(taskId, db)).toMatchObject({ assignee_id: null, start_date: today(db) });
});
