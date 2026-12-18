import { expect, test } from 'vitest';
import { resolvePending, review } from '$lib/offline/commands';
import { reviewCount } from '$lib/offline/pending-review';
import { outgoing } from '$lib/offline/engine';
import { Planning } from '$lib/server/planning';
import {
  createProfile, createProject, createTask, deleteProfile, deleteTask, getBacklog, getTask, listProjects,
  setProjectCompleted, today,
} from '$lib/server/repository';
import { push } from '$lib/server/sync/write';
import { device, fresh, next } from './offline-device';

test.each(['complete', 'delete'])('recovery excludes a later Project %s and rejects a stale choice', (action) => {
  const db = fresh();
  const source = createProject('Work', db);
  const destination = createProject('Home', db);
  const local = device(db);
  local.save('project', 'create', { title: 'Pack' }, { id: source });
  setProjectCompleted(source, true, db);
  local.sync();
  const [old] = review(local.state);
  expect(old.projectOptions).toMatchObject([{ name: 'Home' }]);
  local.save('project', action, { completed: true }, { id: destination });
  local.restart();
  const [current] = review(local.state);
  expect(current.projectOptions).toEqual([]);
  expect(() => resolvePending(local.state, old.id, 'rehome', next(), old.projectOptions![0].key, old.version))
    .toThrow(/active project/);
  resolvePending(local.state, current.id, 'rehome', next(), '', current.version);
  local.sync();
  local.expectClean();
  expect(getBacklog({}, db)).toMatchObject([{ title: 'Pack', project_ids: [] }]);
});

test('a Project reopened after the failed creation cannot accept an earlier Task', () => {
  const db = fresh();
  const source = createProject('Work', db);
  const destination = createProject('Home', db);
  setProjectCompleted(destination, true, db);
  const local = device(db);
  local.save('project', 'create', { title: 'Pack' }, { id: source });
  setProjectCompleted(source, true, db);
  local.sync();
  local.save('project', 'complete', { completed: false }, { id: destination });
  expect(review(local.state)[0].projectOptions).toEqual([]);
  local.sync();
  const [current] = review(local.state);
  expect(current.projectOptions).toMatchObject([{ name: 'Home' }]);
  resolvePending(local.state, current.id, 'rehome', next(), current.projectOptions![0].key, current.version);
  local.sync();
  local.expectClean();
  expect(getBacklog({}, db)).toMatchObject([{ title: 'Pack', project_ids: [destination] }]);
});

test.each([true, false])('Save as new asks who created a mixed-Profile copy, removed Profile %s', (removed) => {
  const db = fresh();
  const sam = createProfile('Sam', db);
  const alex = createProfile('Alex', db);
  const id = createTask({ title: 'Original' }, db);
  const projectId = createProject('House', db);
  const local = device(db);
  local.save('backlog', 'edit', { id, title: 'First', remainingHours: '1.5', leadTimeDays: 2 });
  local.save('backlog', 'edit', {
    id, title: 'Copy', details: 'Notes', duration: '1h', dueAt: '2028-02-29',
  }, {}, sam);
  local.save('backlog', 'addProject', { taskId: id, projectId });
  deleteTask(id, db);
  if (removed) deleteProfile(sam, 'Sam', db);
  local.sync();
  local.restart();
  const [item] = review(local.state);
  expect(reviewCount(local.state)).toBe(1);
  expect(local.state.pending).toHaveLength(3);
  expect(item.person).toContain('Default');
  expect(item.person).toContain(removed ? 'Sam (removed)' : 'Sam');
  expect(item.profileChoice?.role).toBe('author');
  const options = item.profileChoice!.options;
  expect(options.some((p) => p.name === 'Sam')).toBe(!removed);
  expect(() => resolvePending(local.state, item.id, 'copy', next(), undefined, item.version)).toThrow();
  const chosen = options.find((p) => p.name === 'Alex')!;
  resolvePending(local.state, item.id, 'author', next(), chosen.key, item.version, next);
  local.restart();
  local.sync();
  local.expectClean();
  expect(getBacklog({}, db)).toMatchObject([{
    title: 'Copy', details: 'Notes', duration_bucket: '1h', due_at: '2028-02-29',
    remaining_effort_minutes: 90, lead_time_days: 2, creator_id: alex, project_ids: [projectId],
  }]);
});

function recover(split = false) {
  const db = fresh();
  const id = createTask({ title: 'Original' }, db);
  const local = device(db);
  // End the initial upload immediately after the rejected Schedule and edit.
  if (split) {
    for (let i = 0; i < 48; i++) local.save('projects', 'create', { name: 'Before ' + i });
  }
  local.save('calendar', 'schedule', { taskId: id, assigneeId: 1 });
  local.save('backlog', 'edit', { id, title: 'Copy' });
  // Leave 48 unrelated writes between the first and second Schedule after
  // recovery, so creating the copy and assigning it fill the first upload.
  if (split) {
    for (let i = 0; i < 48; i++) local.save('projects', 'create', { name: 'Project ' + i });
  }
  local.save('calendar', 'schedule', { taskId: id, assigneeId: 'everyone' });
  deleteTask(id, db);
  local.sync();
  const [item] = review(local.state);
  expect(item.canCopy).toBe(true);
  expect(item.profileChoice).toBeUndefined();
  resolvePending(local.state, item.id, 'copy', next(), item.editable, item.version, next);
  local.restart();
  return { db, local };
}

test('Save as new carries both Schedules through a lost reply', () => {
  const { db, local } = recover();
  const sent = outgoing(local.state)!;
  push(db, sent.identity, sent.deviceId, sent.commands);
  local.restart();
  local.sync();
  local.expectClean();
  expect(getBacklog({}, db)).toMatchObject([
    { title: 'Copy', assignee_id: null, start_date: today(db), scheduleVersion: 2 },
  ]);
});

test('a peer assigning the copy first cannot authorize the next Schedule', () => {
  const { db, local } = recover();
  const sent = outgoing(local.state)!;
  push(db, sent.identity, sent.deviceId, sent.commands.slice(0, 1));
  const [copy] = getBacklog({}, db);
  new Planning(db).assign(copy.id, 1);
  local.sync();
  expect(getTask(copy.id, db)?.assignee_id).toBe(1);
  expect(review(local.state)).toMatchObject([
    { verb: 'schedule', problem: expect.stringMatching(/another device/i) },
  ]);
});

test('folding a Project rename preserves the completion guard on the new Project', () => {
  const db = fresh();
  const local = device(db);
  local.save('projects', 'create', { name: 'Work' });
  const id = local.view('projects').projects[0].id;
  local.save('projects', 'rename', { id, name: 'Local' });
  local.save('projects', 'complete', { id, completed: true });
  const peer = createProject('Work', db);
  local.sync();
  const [issue] = review(local.state);
  resolvePending(local.state, issue.id, 'mine', next(), 'Local', issue.version);
  local.restart();
  local.sync();
  local.expectClean();
  const projects = listProjects(db);
  expect(projects.find((p) => p.id === peer)).toMatchObject({ name: 'Work', state: 'active' });
  expect(projects.find((p) => p.id !== peer)).toMatchObject({ name: 'Local', state: 'archived' });
});

test('a recovered link waits for a missing assignee while unrelated work syncs', () => {
  const db = fresh();
  const id = createTask({ title: 'Original' }, db);
  const projectId = createProject('House', db);
  const sam = createProfile('Sam', db);
  const local = device(db);
  local.save('calendar', 'schedule', { taskId: id, assigneeId: sam });
  local.save('backlog', 'edit', { id, title: 'Copy' });
  local.save('backlog', 'addProject', { taskId: id, projectId });
  deleteTask(id, db);
  deleteProfile(sam, 'Sam', db);
  local.sync();
  const [item] = review(local.state);
  local.save('backlog', 'create', { title: 'Unrelated' });
  resolvePending(local.state, item.id, 'copy', next(), item.editable, item.version, next);
  local.sync();
  const tasks = getBacklog({}, db);
  expect(tasks.map((t) => t.title).sort()).toEqual(['Copy', 'Unrelated']);
  const copy = tasks.find((t) => t.title === 'Copy')!;
  expect(copy.project_ids).toEqual([]);
  const [schedule, link] = review(local.state);
  expect(link).toMatchObject({ verb: 'link', waiting: true });
  resolvePending(local.state, schedule.id, 'assignee', next(), 'everyone', schedule.version);
  local.sync();
  local.expectClean();
  expect(getTask(copy.id, db)).toMatchObject({ project_ids: [projectId], start_date: today(db) });
});

test.each([true, false])('recovered Schedule crosses batches with peer edit %s', (peerEdit) => {
  const { db, local } = recover(true);
  expect(outgoing(local.state)?.commands).toHaveLength(50);
  local.sync();
  const [copy] = getBacklog({}, db);
  expect(copy).toMatchObject({ title: 'Copy', assignee_id: 1, scheduleVersion: 1 });
  if (peerEdit) {
    const planning = new Planning(db);
    planning.assign(copy.id, 'none');
    planning.assign(copy.id, 1);
  }
  local.restart();
  local.sync();
  if (peerEdit) {
    expect(getTask(copy.id, db)?.assignee_id).toBe(1);
    expect(review(local.state)).toMatchObject([{ verb: 'schedule', problem: expect.any(String) }]);
  } else {
    local.expectClean();
    expect(getTask(copy.id, db)).toMatchObject({ assignee_id: null, start_date: today(db) });
  }
});
