import { device as offlineDevice, next as key } from './offline-device';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createDatabase } from '$lib/server/db';
import { Chores } from '$lib/server/chores';
import { Planning } from '$lib/server/planning';
import { createProject, getProject, setProjectCompleted, createProfile, createTask, deleteProfile, getTask, today, type Sqlite } from '$lib/server/repository';
import { pull } from '$lib/server/sync/read';
import { capabilities } from '$lib/server/sync/write';
import { publish } from '$lib/offline/engine';
import { project, resolvePending, review } from '$lib/offline/commands';
import { snapshot } from '$lib/offline/views';
import type { Row } from '$lib/offline/plan';

const first = '2026-12-16', next = '2026-12-17', later = '2026-12-19';
const clock = (date: string) => vi.setSystemTime(new Date(date + 'T12:00:00'));
const rule = { frequency: 'daily', startDate: first, interval: 1, weekdays: [], months: [], monthDays: [] };
let db: Sqlite, planning: Planning, chores: Chores, partner: number;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  clock(first);
  db = createDatabase(':memory:').sqlite;
  planning = new Planning(db);
  chores = new Chores(db);
  partner = createProfile('Partner', db);
});
afterEach(() => {
  db.close();
  vi.useRealTimers();
});

function device() {
  const client = offlineDevice(db);
  return {
    sync: client.sync,
    get state() { return client.state; },
    save(action: string, fields: Row, profileId = 1, day = today(db)) {
      const view = action === 'active' ? 'chores' : ['create', 'complete'].includes(action) ? 'projects' : action === 'plan' ? 'backlog' : 'now';
      client.setDay(day);
      client.save(view, action, fields, {}, profileId);
    },
  };
}
const recipients = () => db.prepare('SELECT profile_id FROM task_completions ORDER BY profile_id').pluck().all();

test('Unqueue stays above a reopened Task in the same Profile’s Backlog after sync', () => {
  const [a, b, c, d] = ['A', 'B', 'C', 'D'].map(title => createTask({title}, db));
  const client = offlineDevice(db);
  client.save('backlog', 'state', {id:d, state:'completed'});
  client.save('backlog', 'plan', {taskId:c, planned:true}, {}, partner);
  client.save('now', 'remove', {id:c}, {}, partner);
  client.save('backlog', 'state', {id:d, state:'open'});
  const order = () => client.view('backlog', {}, partner).tasks.map((task: Row) => task.id);
  expect(order()).toEqual([c, d, b, a]);
  client.sync();
  client.expectClean();
  expect(order()).toEqual([c, d, b, a]);
});

test.each(['plan', 'schedule', 'quickAdd'] as const)('midnight preserves Queue and Backlog order for %s', action => {
  const a = createTask({ title: 'A' }, db);
  planning.assign(a, 1, next);
  const b = action === 'quickAdd' ? undefined : createTask({ title: 'B' }, db);
  const d = device();
  if (action === 'quickAdd') d.save(action, { title: 'B' });
  else if (action === 'plan') d.save(action, { taskId: b, planned: true });
  else d.save(action, { taskId: b, assigneeId: 1 });
  const titles = (view: string) => snapshot(d.state, today(db), view).data.tasks.map((t: Row) => t.title);
  expect(titles('now')).toEqual(['B']);
  clock(next);
  const before = ['now', 'backlog'].map(titles);
  d.sync();
  expect(d.state.pending).toEqual([]);
  expect(['now', 'backlog'].map(titles)).toEqual([['A', 'B'], ['A', 'B']]);
  expect(before).toEqual(['now', 'backlog'].map(titles));
  expect(snapshot(d.state, next, 'now').data.tasks[1].start_date).toBe(first);
});

test.each(['focus', 'unqueue', 'complete'] as const)('overnight %s keeps placement current and history dated', action => {
  const [a, b, c] = ['A','B','C'].map(title => createTask({ title }, db));
  planning.assign(a, 1, next);
  planning.queue(1, b);
  planning.queue(1, c);
  const d = device();
  if (action === 'focus') d.save('section', { id: b, section: 'focus' });
  if (action === 'unqueue') d.save('remove', { id: b });
  if (action === 'complete') d.save('state', { id: b, state: 'completed' });
  clock(next);
  const order = () => ['now', 'backlog'].map(view =>
    snapshot(d.state, next, view).data.tasks.map((t: Row) => [t.title, t.section]));
  const before = order();
  d.sync();
  expect(d.state.pending).toEqual([]);
  expect(order()).toEqual(before);
  if (action === 'focus') expect(before[0][0]).toEqual(['B', 'focus']);
  if (action === 'unqueue') {
    expect(before[0][0]).toEqual(['B', 'also']);
    expect(db.prepare('SELECT hide_date FROM task_day_hides').pluck().get()).toBe(first);
  }
  if (action === 'complete') {
    expect(before[0]).toEqual([['C', 'also'], ['A', 'also']]);
    expect(db.prepare('SELECT day_date FROM task_completions').pluck().get()).toBe(first);
  }
});

test.each([true, false])('overnight dismissal and shared completion converge, hide first %s', (hideFirst) => {
  const id = createTask({ title: 'Pack' }, db);
  planning.assign(id, null);
  const hide = device(), done = device();
  hide.save('remove', { id }, partner);
  done.save('state', { id, state: 'completed' });
  clock(next);
  createProfile('Later', db);
  for (const client of hideFirst ? [hide, done] : [done, hide]) {
    client.sync();
    expect(client.state.pending).toEqual([]);
  }
  expect(recipients()).toEqual([1]);
  expect(db.prepare('SELECT hide_date FROM task_day_hides').pluck().get()).toBe(first);
});

test('a delayed dismissal never removes the completing actor or grants a replacement history', () => {
  const id = createTask({ title: 'Pack' }, db);
  planning.assign(id, null);
  const hide = device(), done = device();
  hide.save('remove', { id });
  done.save('state', { id, state: 'completed' });
  deleteProfile(partner, 'Partner', db);
  createProfile('Replacement', db);
  done.sync();
  hide.sync();
  expect(recipients()).toEqual([1]);
});

test('a historical dismissal allows sharing without reordering today', () => {
  const id = createTask({ title: 'Pack' }, db);
  planning.assign(id, partner);
  const d = device();
  d.save('remove', { id }, partner);
  d.save('plan', { taskId: id, planned: true });
  clock(next);
  planning.queue(partner, createTask({ title: 'Keep position' }, db));
  const before = planning.view(partner);
  d.sync();
  expect(d.state.pending).toEqual([]);
  expect(planning.view(partner)).toEqual(before);
  expect(getTask(id, db)?.assignee_id).toBeNull();
});

test('a future completion requires review, a future schedule is intentional', () => {
  const id = createTask({ title: 'Pack' }, db), d = device();
  d.save('schedule', { taskId: id, assigneeId: 1, startDate: later });
  d.save('state', { id, state: 'completed' }, 1, next);
  d.sync();
  expect(getTask(id, db)).toMatchObject({ state: 'open', start_date: later });
  expect(recipients()).toEqual([]);
  const [item] = review(d.state);
  expect(item.problem).toMatch(/clock/);
  resolvePending(d.state, item.id, 'mine', key(), undefined, item.version);
  d.sync();
  expect(d.state.pending).toEqual([]);
  expect(db.prepare('SELECT day_date FROM task_completions').pluck().get()).toBe(first);
});

test.each([1, 49, 50, 51])('observed check after %i commands projects exactly one turn', (size) => {
  const input = { title: 'Bins', rule, assigneeIds: [1, partner] };
  const id = chores.create(input);
  chores.edit(id, 0, { ...input, rule: { ...rule, startDate: next } });
  const d = device(), [o] = chores.due(null);
  for (let i = 0; i < size; i++) d.save('create', { name: 'Project ' + i });
  d.save('choreComplete', { occurrenceId: o.id, revision: o.revision, completed: true });
  clock(later);
  chores.due(null);
  d.sync();
  expect(d.state.pending).toHaveLength(Math.max(0, size + 1 - 50));
  const expected = { due_date: next, occurrence_count: 3, last_due_date: later, assignee_id: partner };
  expect(project(d.state, later).outstanding(id)).toMatchObject(expected);
  d.sync();
  expect(d.state.pending).toEqual([]);
  expect(chores.due(null)).toMatchObject([expected]);
  expect(chores.view().completedChores).toMatchObject([{ occurrence_count: 1, last_due_date: first }]);
  expect(db.prepare('SELECT next_assignee FROM chores').pluck().get()).toBe(1);
});

test('a pause followed by a changed rule retains the last date actually seen', () => {
  const input = { title: 'Bins', rule, assigneeIds: [1, partner] };
  const id = chores.create(input);
  chores.setActive(id, 0, false);
  clock(next);
  chores.edit(id, 1, { ...input, rule: { ...rule, startDate: later } });
  chores.setActive(id, 2, true);
  const d = device(), [o] = chores.due(null);
  d.save('choreComplete', { occurrenceId: o.id, revision: o.revision, completed: true });
  clock(later);
  chores.due(null);
  d.sync();
  expect(d.state.pending).toEqual([]);
  expect(chores.due(null)).toMatchObject([{ due_date: later, occurrence_count: 1, assignee_id: partner }]);
});

test.each([true, false])('deletion preserves the next survivor, open turn %s', (open) => {
  const third = createProfile('Third', db);
  chores.create({ title: 'Bins', rule, assigneeIds: [partner, 1, third] });
  const [o] = chores.due(null);
  if (!open) chores.complete(o.id, o.revision, true, partner);
  deleteProfile(partner, 'Partner', db);
  if (open) {
    const [current] = chores.due(null);
    expect(current.assignee_id).toBeNull();
    expect(() => chores.complete(o.id, o.revision, true, 1)).toThrow(/changed/);
    chores.complete(current.id, current.revision, true, 1);
  }
  expect(chores.due(null, next)[0].assignee_id).toBe(1);
});

test.each(['untouched', 'direct', 'replay'] as const)('removing the next participant preserves turn after %s', mode => {
  const third = createProfile('Third', db);
  const id = chores.create({ title: 'Bins', rule, assigneeIds: [1, partner, third] });
  const [a] = chores.due(null);
  chores.complete(a.id, a.revision, true, 1);
  clock(next);
  const [b] = chores.due(null);
  chores.complete(b.id, b.revision, true, partner);
  deleteProfile(third, 'Third', db);
  const done = chores.view().completedChores.find(o => o.id === b.id)!;
  if (mode === 'direct') {
    chores.complete(done.id, done.revision, false, partner);
    const [open] = chores.due(null);
    chores.complete(open.id, open.revision, true, partner);
  } else if (mode === 'replay') {
    const d = device();
    d.save('choreComplete', { occurrenceId: done.id, revision: done.revision, completed: false }, partner);
    d.save('choreComplete', { occurrenceId: done.id, revision: done.revision + 1, completed: true }, partner);
    expect(project(d.state, later).outstanding(id)?.assignee_id).toBe(1);
    d.sync();
    expect(d.state.pending).toEqual([]);
  }
  expect(chores.due(null, later)[0].assignee_id).toBe(1);
});

test.each([0, 1])('rechecking a shared occurrence with %i participants left', count => {
  const people = count ? [partner, 1] : [partner];
  chores.create({ title: 'Bins', rule, assigneeIds: people });
  deleteProfile(partner, 'Partner', db);
  const [open] = chores.due(null);
  expect(open.assignee_id).toBeNull();
  chores.complete(open.id, open.revision, true, 1);
  const [done] = chores.view().completedChores;
  chores.complete(done.id, done.revision, false, 1);
  const [reopened] = chores.due(null);
  chores.complete(reopened.id, reopened.revision, true, 1);
  expect(chores.due(null, next)[0].assignee_id).toBe(count ? 1 : null);
});

test('Project history keeps the action day through later reads, upload and reopening', () => {
  const id = createProject('Paper', db);
  const recent = createProject('Ink', db);
  const d = device();
  d.save('complete', { id, completed: true });
  const history = () => snapshot(d.state, today(db), 'projects').data.completedProjects;
  expect(history()).toMatchObject([{ id, completion_day: first }]);
  clock(next);
  setProjectCompleted(recent, true, db);
  expect(history()).toMatchObject([{ id, completion_day: first }]);
  d.sync();
  expect(d.state.pending).toEqual([]);
  expect(history()).toMatchObject([{ id: recent, completion_day: next }, { id, completion_day: first }]);
  expect(getProject(id, db)?.completion_day).toBe(first);
  d.save('complete', { id, completed: false });
  d.sync();
  expect(getProject(id, db)).toMatchObject({ completion_day: null, completed_at: null });
  clock(later);
  d.save('complete', { id, completed: true });
  d.sync();
  expect(history()[0]).toMatchObject({ id, completion_day: later });
});

test.each(['read ahead', 'reassigned', 'undone', 'changed count'])(
  'offline reassignment follows the same outstanding turn after a peer %s',
  (peer) => {
    chores.create({ title: 'Dishes', rule, assigneeIds: [1, partner] });
    const [o] = chores.due(null);
    const d = device();
    d.save('choreAssign', { occurrenceId: o.id, revision: o.revision, assigneeId: partner });
    if (peer === 'reassigned') chores.assign(o.id, o.revision, null, 1);
    if (peer === 'undone') {
      chores.complete(o.id, o.revision, true, 1);
      chores.complete(o.id, o.revision + 1, false, 1);
    }
    clock(later);
    chores.due(null);
    if (peer === 'changed count') db.exec('UPDATE chore_occurrences SET occurrence_count = 3');
    d.sync();
    if (peer === 'read ahead') {
      expect(d.state.pending).toEqual([]);
      expect(chores.due(null)).toMatchObject([{ assignee_id: partner, occurrence_count: 4 }]);
    } else {
      expect(d.state.pending[0]?.problem).toBeTruthy();
      expect(chores.due(null)[0].assignee_id).toBe(peer === 'reassigned' ? null : 1);
    }
  },
);

test.each([false, true])('Undo after an offline pause checks the confirmed occurrence, peer rechecked %s', (peer) => {
  const id = chores.create({ title: 'Bins', rule, assigneeIds: [1, partner] });
  const [o] = chores.due(null);
  chores.complete(o.id, o.revision, true, 1);
  const d = device();
  d.save('active', { id, revision: 0, active: false });
  d.save('choreComplete', { occurrenceId: o.id, revision: o.revision + 1, completed: false });
  if (peer) {
    chores.complete(o.id, o.revision + 1, false, partner);
    chores.complete(o.id, o.revision + 2, true, partner);
  }
  d.sync();
  if (peer) {
    expect(d.state.pending.some(p => p.problem)).toBe(true);
    expect(chores.view().completedChores[0].completed_by).toBe(partner);
  } else {
    expect(d.state.pending).toEqual([]);
    expect(chores.due(null)[0].assignee_id).toBe(1);
  }
});

test.each([true,false])('Completion history agrees before and after replay, legacy %s',legacy=>{
  db.prepare("UPDATE settings SET value='America/New_York' WHERE key='timezone'").run();
  const task=createTask({title:'Everyone'},db);
  planning.assign(task,null,first);
  const d=device();
  d.save('state',{id:task,state:'completed'});
  if (legacy) delete d.state.pending[0].command.action.profilesSeen;
  // 04:59 UTC still belongs to the action day in New York.
  const late=createProfile('New arrival',db);
  const set=db.prepare('UPDATE profiles SET created_at=? WHERE id=?');
  set.run(next+' 04:59:00',partner);
  set.run(next+' 05:00:00',late);
  clock(next);
  const page=pull(db,{since:d.state.cursor},d.state.identity);
  if ('error' in page) throw Error(page.error);
  publish(d.state,{page:{...page,capabilities},records:page.records,full:false});
  const history=()=>project(d.state,next).rows('task_completions').map(r=>r.profile_id).sort();
  expect(history()).toEqual([1,partner]);
  d.sync();
  expect(d.state.pending).toHaveLength(0);
  expect(history()).toEqual(recipients());
  expect(recipients()).toEqual([1,partner]);
});
