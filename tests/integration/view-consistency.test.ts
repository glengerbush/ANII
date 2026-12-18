import { expect, test, vi } from 'vitest';
import { Chores } from '$lib/server/chores';
import { shiftDate } from '$lib/calendar';
import { scheduleTask, createProfile, deleteProfile, createProject, deleteProject, createTask, setTaskState, getCompletedHistory, getBacklog, getCompletedNow, today } from '$lib/server/repository';
import { device, fresh } from './offline-device';

test('a Project filter survives its first upload in Backlog and Completed', () => {
  const db = fresh();
  const d = device(db);
  d.save('projects', 'create', { name: 'Trip' });
  const project = String(d.view('projects').projects[0].id);
  d.save('project', 'create', { title: 'Tickets' }, { id: project });
  d.save('project', 'create', { title: 'Packing' }, { id: project });
  const task = d.view('backlog').tasks.find((t: { title: string }) => t.title === 'Tickets');
  d.save('backlog', 'state', { id: task.id, state: 'completed' });
  d.sync();
  d.expectClean();
  d.restart();
  const permanent = d.view('projects').projects[0].id;
  expect(String(permanent)).not.toBe(project);
  expect(d.view('backlog', { project })).toMatchObject({
    filters: { project: permanent }, tasks: [{ title: 'Packing' }], completedTasks: [{ title: 'Tickets' }],
  });
  expect(d.view('completed', { project, mode: 'all' })).toMatchObject({
    filters: { project: permanent }, tasks: [{ title: 'Tickets' }],
  });
});

test('Completed uses the same trimmed search and visible filters after download', () => {
  const db = fresh();
  const id = createTask({ title: 'Paint room' }, db);
  setTaskState(id, 'completed', db);
  const d = device(db);
  const data = d.view('completed', { mode: 'all', q: '  Paint  ', due: '1', assignee: 'everyone' });
  expect(data.tasks.map((task: { id: number }) => task.id)).toEqual([id]);
  expect(data.filters).toEqual({ q: 'Paint', project: undefined });
  expect(d.view('completed', {date:'0001-01-01'}).previousDate).toBeNull();
  expect(d.view('completed', {date:'9999-12-31'}).nextDate).toBeNull();
});

test('Completions within one second keep the same order before and after download', () => {
  const db = fresh();
  for (const title of ['One', 'Two', 'Three']) setTaskState(createTask({title}, db), 'completed', db);
  db.exec("UPDATE task_completions SET completed_at='2026-12-16 12:00:00'; UPDATE tasks SET completed_at='2026-12-16 12:00:00'");
  const d = device(db);
  const ids = (tasks: {id:number}[]) => tasks.map(t => t.id);
  expect(ids(d.view('completed').tasks)).toEqual(ids(getCompletedHistory({},db)));
  expect(ids(d.view('now').completedTasks)).toEqual(ids(getCompletedNow(today(db),db)));
  expect(ids(d.view('backlog').completedTasks)).toEqual(ids(getBacklog({state:'completed'},db)));
});

test('Chores keep the same active, paused and recent completion order after download', () => {
  const db = fresh();
  const chores = new Chores(db);
  const rule = { startDate: today(db), frequency: 'daily', interval: 1, weekdays: [], months: [], monthDays: [] };
  for (const title of ['Weed', 'Water', 'Dishes']) chores.create({ title, rule, assigneeIds: [] });
  const first = chores.view().chores[0];
  chores.setActive(first.id, first.revision, false);
  for (const item of chores.due(null)) chores.complete(item.id, item.revision, true, 1);
  db.exec("UPDATE chore_occurrences SET completed_at='2026-12-16 12:00:00'");
  const local = device(db).view('chores');
  const server = chores.view();
  for (const group of ['chores', 'completedChores'] as const)
    expect.soft(local[group].map((c: {title:string}) => c.title)).toEqual(server[group].map(c => c.title));
});

test('two offline Chore completions show the latest turn first for Undo', () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const db = fresh();
  const rule = { startDate: today(db), frequency: 'daily', interval: 1, weekdays: [], months: [], monthDays: [] };
  new Chores(db).create({ title: 'Water', rule, assigneeIds: [] });
  const d = device(db);
  const tomorrow = shiftDate(today(db), 1);
  for (const day of [today(db), tomorrow]) {
    d.setDay(day);
    const item = d.view('chores').dueChores[0];
    d.save('chores', 'choreComplete', { occurrenceId: item.id, revision: item.revision, completed: true });
  }
  d.restart();
  const latest = d.view('chores').completedChores[0];
  expect(latest.due_date).toBe(tomorrow);
  d.save('chores', 'choreComplete', { occurrenceId: latest.id, revision: latest.revision, completed: false });
  expect(d.view('chores').dueChores[0].due_date).toBe(tomorrow);
});

test('removing Profile and Project filters keeps the remaining Backlog search', () => {
  const db = fresh();
  const person = createProfile('Painter', db);
  const project = createProject('Porch', db);
  createTask({ title: 'Paint railing' }, db, person);
  createTask({ title: 'Order supplies' }, db);
  const d = device(db);
  const query = { assignee: String(person), creator: String(person), project: String(project), q: 'Paint' };
  expect(d.view('backlog', query).tasks).toHaveLength(0);
  deleteProfile(person, 'Painter', db);
  deleteProject(project, db);
  d.sync();
  expect(d.view('backlog', query)).toMatchObject({
    filters: { q: 'Paint', project: undefined, creator: undefined, assignee: undefined },
    tasks: [{ title: 'Paint railing' }],
  });
});

test('Calendar falls back to the active Profile after a filtered Profile disappears', () => {
  const db = fresh();
  const deleted = createProfile('Former', db);
  const active = createProfile('Active', db);
  scheduleTask(createTask({ title: 'Mine' }, db), today(db), active, db);
  scheduleTask(createTask({ title: 'Everyone' }, db), today(db), null, db);
  scheduleTask(createTask({ title: 'Other' }, db), today(db), 1, db);
  const d = device(db);
  const query = {profile: String(deleted)};
  expect(d.view('calendar', query, active).tasks).toHaveLength(1);
  deleteProfile(deleted, 'Former', db);
  d.sync();
  const result = d.view('calendar', query, active);
  expect(result.selectedProfile).toBe(String(active));
  expect(result.tasks.map((t: {title:string}) => t.title)).toEqual(['Everyone', 'Mine']);
});

test('offline Completed search drops a removed Project and keeps the text filter', () => {
  const db = fresh();
  const id = createProject('House', db);
  const chosen = createTask({title: 'Vent', projectIds: [id]}, db);
  setTaskState(chosen, 'completed', db);
  setTaskState(createTask({title: 'Window'}, db), 'completed', db);
  const d = device(db);
  const query = {mode: 'all', q: 'Vent', project: String(id)};
  expect(d.view('completed', query).filters.project).toBe(id);
  deleteProject(id, db);
  d.sync();
  expect(d.view('completed', query)).toMatchObject({
    filters: {q: 'Vent', project: undefined},
    tasks: [{id: chosen}],
  });
});

test('Now excludes other rotations and Chores decorates only the newest 100 completions', () => {
  const db = fresh();
  const other = createProfile('Sam', db);
  const chores = new Chores(db);
  const rule = { startDate: today(db), frequency: 'daily', interval: 1, weekdays: [], months: [], monthDays: [] };
  chores.create({title:'Dishes', notes:'Daily', rule, assigneeIds:[other,1]});
  chores.create({title:'Water', rule, assigneeIds:[1,other]});
  const source = chores.view();
  const id = source.chores[0].id;
  const insert = db.prepare(`INSERT INTO chore_occurrences
    (chore_id, due_date, last_due_date, occurrence_count, assignee_id, completed_by, completed_at)
    VALUES (?, ?, ?, 1, ?, ?, ?)`);
  for (let i = 1; i <= 110; i++) {
    const date = shiftDate(today(db), -i);
    insert.run(id, date, date, other, other, date + ' 12:00:00');
  }
  const local = device(db);
  expect(local.view('now').dueChores.map((c:{title:string})=>c.title)).toEqual(['Water']);
  const view = local.view('chores');
  expect(view.chores.map((c:{assigneeIds:number[]})=>c.assigneeIds)).toEqual([[other,1],[1,other]]);
  expect(view.completedChores).toHaveLength(100);
  expect(view.completedChores.map((c:{due_date:string})=>c.due_date))
    .toEqual(chores.view().completedChores.map(c=>c.due_date));
  expect(view.completedChores[99]).toMatchObject({title:'Dishes', notes:'Daily', completed_by_name:'Sam'});
});
