import { expect, test } from 'vitest';
import { shiftDate } from '$lib/calendar';
import { resolvePending, review } from '$lib/offline/commands';
import {
  createProfile, createProject, createTask, deleteProfile, deleteTask, getBacklog, getNow, getProject,
  listProjects, today,
} from '$lib/server/repository';
import { device, fresh, next } from './offline-device';

test('Keep mine repairs a bad device day for Quick add, Task edits and Project writes', () => {
  const db = fresh();
  const day = today(db);
  const taskId = createTask({ title: 'Original' }, db);
  const projectId = createProject('Draft', db);
  const local = device(db);
  local.setDay(shiftDate(day, 3));
  local.save('now', 'quickAdd', { title: 'Urgent' });
  local.save('backlog', 'edit', { id: taskId, title: 'Updated' });
  local.save('projects', 'create', { name: 'Garden' });
  local.save('projects', 'rename', { id: projectId, name: 'Renamed' });
  local.setDay(day);
  local.sync();
  local.restart();
  const items = review(local.state);
  expect(items).toHaveLength(4);
  for (const item of items) {
    expect(item.problem).toMatch(/clock/);
    resolvePending(local.state, item.id, 'mine', next(), item.editable, item.version);
  }
  local.sync();
  local.expectClean();
  expect(getNow(day, db)).toMatchObject([{ title: 'Urgent', start_date: day }]);
  expect(getBacklog({}, db).find((t) => t.id === taskId)?.title).toBe('Updated');
  expect(getProject(projectId, db)?.name).toBe('Renamed');
  expect(listProjects(db).map((p) => p.name)).toContain('Garden');
});

test('Save as new and author recovery also repair a bad device day', () => {
  const db = fresh();
  const day = today(db);
  const sam = createProfile('Sam', db);
  const taskId = createTask({ title: 'Original' }, db);
  const local = device(db);
  local.setDay(shiftDate(day, 3));
  local.save('backlog', 'edit', { id: taskId, title: 'Recovered' });
  local.save('now', 'quickAdd', { title: 'Urgent' }, {}, sam);
  deleteTask(taskId, db);
  deleteProfile(sam, 'Sam', db);
  local.setDay(day);
  local.sync();
  const [copy, author] = review(local.state);
  expect(copy.canCopy).toBe(true);
  resolvePending(local.state, copy.id, 'copy', next(), copy.editable, copy.version, next);
  const key = author.profileChoice!.options[0].key;
  resolvePending(local.state, author.id, 'author', next(), key, author.version);
  local.sync();
  local.expectClean();
  expect(getNow(day, db)).toMatchObject([{ title: 'Urgent', start_date: day }]);
  expect(getBacklog({}, db).map((t) => t.title)).toContain('Recovered');
});
