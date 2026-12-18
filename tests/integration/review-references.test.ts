import { expect, test, vi } from 'vitest';
import { device, fresh, next } from './offline-device';
import { resolvePending, review } from '$lib/offline/commands';
import {
  addDependency,
  removeDependency,
  removeTaskProject,
  deleteTask,
  today,
  createProject,
  createTask,
  setProjectCompleted,
  renameProject,
  getTask,
  createProfile,
  renameProfile,
  assignTask,
  updateTask,
} from '$lib/server/repository';

test('Keep mine cannot attach a Task to a renamed Project without a new review', () => {
  const db = fresh();
  const project = createProject('Work', db);
  const task = createTask({ title: 'File report' }, db);
  const d = device(db);
  d.save('backlog', 'addProject', { taskId: task, projectId: project });
  setProjectCompleted(project, true, db);
  d.sync();
  setProjectCompleted(project, false, db);
  d.sync();
  const [shown] = review(d.state);
  expect(shown.canRetry).toBe(true);
  expect(shown.local).toContain('Work');
  renameProject(project, 'Family', db);
  createProject('Work', db);
  d.sync();
  expect(review(d.state)[0].local).toContain('Family');
  expect(() => resolvePending(d.state, shown.id, 'mine', next(), undefined, shown.version)).toThrow(
    /review/i,
  );
  const [current] = review(d.state);
  resolvePending(d.state, current.id, 'mine', next(), undefined, current.version);
  d.sync();
  d.expectClean();
  expect(getTask(task, db)?.project_ids).toEqual([project]);
});

test('Keep mine cannot assign a Task to a renamed Profile without a new review', () => {
  const db = fresh();
  const person = createProfile('Sam', db);
  const task = createTask({ title: 'Grocery run' }, db);
  const d = device(db);
  d.save('calendar', 'schedule', { taskId: task, assigneeId: person });
  assignTask(task, 1, undefined, db);
  d.sync();
  const [shown] = review(d.state);
  expect(shown.canRetry).toBe(true);
  expect(shown.local).toContain('Sam');
  renameProfile(person, 'Taylor', db);
  createProfile('Sam', db);
  d.sync();
  expect(review(d.state)[0].local).toContain('Taylor');
  expect(() => resolvePending(d.state, shown.id, 'mine', next(), undefined, shown.version)).toThrow(
    /review/i,
  );
  const [current] = review(d.state);
  resolvePending(d.state, current.id, 'mine', next(), undefined, current.version);
  d.sync();
  d.expectClean();
  expect(getTask(task, db)?.assignee_id).toBe(person);
});

test('renaming only the original assignee requires another Schedule review', () => {
  const db = fresh();
  const sam = createProfile('Sam', db);
  const other = createProfile('Jordan', db);
  const taskId = createTask({ title: 'Collect mail' }, db);
  assignTask(taskId, sam, undefined, db);
  const d = device(db);
  d.save('calendar', 'schedule', { taskId, assigneeId: 'everyone' });
  assignTask(taskId, 1, undefined, db);
  d.sync();
  const [shown] = review(d.state);
  expect(shown.base).toContain('Sam');
  renameProfile(sam, 'Taylor', db);
  d.sync();
  const [latest] = review(d.state);
  expect(latest.base).toContain('Taylor');
  expect(() => resolvePending(d.state, shown.id, 'mine', next(), undefined, shown.version)).toThrow(/review/i);
  renameProfile(other, 'Riley', db);
  d.sync();
  resolvePending(d.state, latest.id, 'mine', next(), undefined, latest.version);
  d.sync();
  d.expectClean();
});

test('Task deletion review binds the original Project and prerequisite names even after unlinking', () => {
  const db = fresh();
  const projectId = createProject('Garden', db);
  const id = createTask({ title: 'Plant', projectId }, db);
  const seed = createTask({ title: 'Buy seeds' }, db);
  addDependency(id, seed, db);
  const d = device(db);
  d.save('backlog', 'deleteTask', { id });
  removeDependency(id, seed, db);
  removeTaskProject(id, projectId, db);
  d.sync();
  const [shown] = review(d.state);
  expect(shown.base).toContain('Plant requires Buy seeds');
  expect(shown.base).toContain('Garden');
  renameProject(projectId, 'Orchard', db);
  d.sync();
  const [renamed] = review(d.state);
  expect(() => resolvePending(d.state, shown.id, 'mine', next(), undefined, shown.version)).toThrow(/review/i);
  updateTask(seed, { title: 'Buy seedlings' }, db);
  d.sync();
  expect(review(d.state)[0].base).toContain('Plant requires Buy seedlings');
  expect(() => resolvePending(d.state, renamed.id, 'mine', next(), undefined, renamed.version)).toThrow(/review/i);
});

test('Backlog moves bind the displayed original neighbor even after the Task moves elsewhere', () => {
  const db = fresh();
  for (const title of ['Tea', 'Milk', 'Coffee', 'Eggs']) createTask({ title }, db);
  const d = device(db), peer = device(db);
  const [a, b, c, last] = d.view('backlog').tasks;
  d.save('backlog', 'move', { taskId: b.id, anchorId: last.id, edge: 'after', group: 'unqueued' });
  peer.save('backlog', 'move', { taskId: b.id, anchorId: c.id, edge: 'after', group: 'unqueued' });
  peer.sync();
  d.sync();
  const [shown] = review(d.state);
  expect(shown.base).toContain(a.title);
  updateTask(a.id, { title: 'Juice' }, db);
  d.sync();
  expect(review(d.state)[0].base).toContain('Juice');
  expect(() => resolvePending(d.state, shown.id, 'mine', next(), undefined, shown.version)).toThrow(/review/i);
});

test('review follows a renamed Task and tolerates unrelated edits', () => {
  const db = fresh();
  const task = createTask({ title: 'Initial' }, db);
  const other = createTask({ title: 'Separate' }, db);
  const d = device(db);
  d.save('calendar', 'schedule', { taskId: task, assigneeId: 'everyone' });
  assignTask(task, 1, undefined, db);
  d.sync();
  const [shown] = review(d.state);
  updateTask(task, { title: 'Changed' }, db);
  d.sync();
  const [current] = review(d.state);
  expect(current.title).toBe('Changed');
  expect(() => resolvePending(d.state, shown.id, 'mine', next(), undefined, shown.version)).toThrow(
    /review/i,
  );
  updateTask(other, { title: 'Other' }, db);
  d.sync();
  resolvePending(d.state, current.id, 'mine', next(), undefined, current.version);
  d.sync();
  d.expectClean();
  expect(getTask(task, db)?.assignee_id).toBeNull();
});

test('Project deletion must still list the same Task names at confirmation', () => {
  const db = fresh();
  const project = createProject('Work', db);
  const d = device(db);
  d.save('projects', 'delete', { id: project });
  const member = createTask({ title: 'Draft', projectId: project }, db);
  d.sync();
  const [shown] = review(d.state);
  expect(shown.server).toContain('Draft');
  updateTask(member, { title: 'Approved' }, db);
  d.sync();
  expect(review(d.state)[0].server).toContain('Approved');
  expect(() => resolvePending(d.state, shown.id, 'mine', next(), undefined, shown.version)).toThrow(
    /review/i,
  );
  expect(getTask(member, db)?.project_ids).toEqual([project]);
});

test('Task deletion identifies affected prerequisites and rechecks their names', () => {
  const db = fresh();
  const id = createTask({ title: 'Plant' }, db);
  const prerequisite = createTask({ title: 'Buy seeds' }, db);
  const d = device(db);
  d.save('backlog', 'deleteTask', { id });
  addDependency(id, prerequisite, db);
  d.sync();
  const [shown] = review(d.state);
  expect(shown.server).toContain('Plant requires Buy seeds');
  updateTask(prerequisite, { title: 'Buy seedlings' }, db);
  d.sync();
  expect(review(d.state)[0].server).toContain('Plant requires Buy seedlings');
  expect(() => resolvePending(d.state, shown.id, 'mine', next(), undefined, shown.version)).toThrow(
    /review/i,
  );
  expect(getTask(id, db)?.title).toBe('Plant');
});

test('Queue up names the current Profile and rejects approval after a rename', () => {
  const db = fresh();
  const sam = createProfile('Sam', db);
  const taskId = createTask({ title: 'Collect mail' }, db);
  const d = device(db);
  d.save('backlog', 'plan', { taskId, planned: true }, {}, sam);
  assignTask(taskId, 1, undefined, db);
  assignTask(taskId, 'none', undefined, db);
  d.sync();
  const [shown] = review(d.state);
  expect(shown.local).toContain('Queue up for Sam');
  renameProfile(sam, 'Taylor', db);
  d.sync();
  expect(review(d.state)[0]).toMatchObject({ person: 'Taylor', local: 'Queue up for Taylor' });
  expect(() => resolvePending(d.state, shown.id, 'mine', next(), undefined, shown.version)).toThrow(/review/i);
});

test('Save as new identifies the linked Project and requires approval of a changed name', () => {
  const db = fresh();
  const id = createTask({ title: 'Packing' }, db);
  const projectId = createProject('Trip', db);
  const d = device(db);
  d.save('backlog', 'edit', { id, title: 'Pack bags' });
  d.save('backlog', 'addProject', { taskId: id, projectId });
  deleteTask(id, db);
  d.sync();
  const [shown] = review(d.state);
  expect(shown.problem).toContain('Trip');
  renameProject(projectId, 'Holiday', db);
  d.sync();
  expect(() => resolvePending(d.state, shown.id, 'copy', next(), undefined, shown.version, next)).toThrow(/review/i);
  const [updated] = review(d.state);
  expect(updated.problem).toContain('Holiday');
  resolvePending(d.state, updated.id, 'copy', next(), undefined, updated.version, next);
  d.sync();
  d.expectClean();
  expect(d.view('project', {id: projectId}).tasks).toMatchObject([{ title: 'Pack bags' }]);
});

test('Quick Add retry requires review if the corrected day changes', () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-04-05T12:00:00Z'));
  const db = fresh();
  const d = device(db);
  d.setDay('2026-04-10');
  d.save('now', 'quickAdd', { title: 'Clock' });
  d.sync();
  const [shown] = review(d.state);
  expect(shown.problem).toMatch(/clock/);
  vi.setSystemTime(new Date('2026-04-06T12:00:00Z'));
  d.sync();
  expect(() => resolvePending(d.state, shown.id, 'mine', next(), undefined, shown.version)).toThrow(/review/i);
  expect(review(d.state)[0].problem).toContain(today(db));
});

test('Project reuse requires reviewing renamed linked Tasks but tolerates unrelated renames', () => {
  const db = fresh();
  const taskId = createTask({ title: 'Project garden' }, db);
  const other = createTask({ title: 'Errand' }, db);
  const d = device(db);
  d.save('backlog', 'createProjectTag', { taskId, projectName: 'Gardening' });
  const projectId = createProject('Gardening', db);
  d.sync();
  const [shown] = review(d.state);
  expect(shown.collision?.reuse).toBeTruthy();
  updateTask(taskId, { title: 'File taxes' }, db);
  d.sync();
  expect(() => resolvePending(d.state, shown.id, 'reuse', next(), shown.collision!.reuse, shown.version))
    .toThrow(/review/i);
  const [current, waiting] = review(d.state);
  expect(current.problem).toContain('File taxes');
  expect(waiting).toMatchObject({ waiting: true, title: 'File taxes' });
  updateTask(other, { title: 'Groceries' }, db);
  d.sync();
  resolvePending(d.state, current.id, 'reuse', next(), current.collision!.reuse, current.version);
  d.sync();
  d.expectClean();
  expect(getTask(taskId, db)?.project_ids).toEqual([projectId]);
});

test('literal Task Notes that match a Project key stay literal across unrelated renames', () => {
  const db = fresh(), id = createTask({ title: 'Key' }, db), project = createProject('Home', db);
  const d = device(db);
  const key = d.view('projects').projects.find((p: {id:number}) => p.id === project).key;
  d.save('backlog', 'edit', { id, title: 'Key', details: key });
  updateTask(id, { details: 'Concurrent' }, db);
  d.sync();
  const [shown] = review(d.state);
  expect(shown.local).toContain(key);
  renameProject(project, 'Garage', db);
  d.sync();
  expect(review(d.state)[0]).toMatchObject({local: shown.local, version: shown.version});
  resolvePending(d.state, shown.id, 'mine', next(), key, shown.version);
  d.sync();
  d.expectClean();
  expect(getTask(id, db)?.details).toBe(key);
});

test('adjacent Schedule reviews preserve individual recipients and refresh after a restart', () => {
  const db = fresh();
  const sam = createProfile('Sam', db);
  const alex = createProfile('Alex', db);
  const ids = ['First', 'Second', 'Third'].map(title => createTask({ title }, db));
  const d = device(db);
  for (const taskId of ids) {
    d.save('calendar', 'schedule', { taskId, assigneeId: sam });
    assignTask(taskId, 1, undefined, db);
  }
  d.sync();
  const initial = review(d.state);
  expect(initial).toHaveLength(3);
  expect(initial.every(item => item.problem && item.canRetry)).toBe(true);
  d.restart();
  assignTask(ids[1], alex, undefined, db);
  d.sync();
  const updated = review(d.state);
  expect(updated[0]).toEqual(initial[0]);
  expect(updated[2]).toEqual(initial[2]);
  expect(updated[1].server).toContain('Alex');
  expect(updated[1].version).not.toEqual(initial[1].version);
  expect(() => resolvePending(d.state, initial[1].id, 'mine', next(), undefined, initial[1].version)).toThrow(/review/i);
});
