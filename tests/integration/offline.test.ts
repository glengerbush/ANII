import { expect, test, vi } from 'vitest';
import { Chores } from '../../src/lib/server/chores';
import { Planning } from '../../src/lib/server/planning';
import { executeTask } from '../../src/lib/server/task-operations';
import {
  createProfile,
  deleteProfile,
  createProject,
  renameProject,
  deleteProject,
  setProjectCompleted,
  addDependency,
  addTaskProject,
  removeTaskProject,
  removeDependency,
  getBacklog,
  getProject,
  createTask,
  deleteTask,
  exportData,
  getNow,
  getTask,
  importData,
  today,
  updateTask,
  type Sqlite,
} from '../../src/lib/server/repository';
import { pull } from '../../src/lib/server/sync/read';
import { capabilities, push } from '../../src/lib/server/sync/write';
import { publish, outgoing } from '../../src/lib/offline/engine';
import { resolvePending, review } from '../../src/lib/offline/commands';
import { snapshot } from '../../src/lib/offline/views';
import type { Row } from '../../src/lib/offline/plan';
import { shiftDate } from '../../src/lib/calendar';

import { next, fresh, device } from './offline-device';

test('cold offline creation, labels, scheduling, task edits and completion replay in sequence', () => {
  const db = fresh(),
    d = device(db);
  d.save('projects', 'create', { name: 'Build' });
  const id = d.view('projects').projects[0].id;
  d.save('project', 'create', { title: 'Pack' }, { id });
  d.restart();
  const task = d.view('project', { id }).tasks[0];
  d.save('backlog', 'edit', {
    id: task.id,
    title: 'Pack boxes',
    details: 'Garage',
    remainingHours: '1.5',
    leadTimeDays: 2,
  });
  d.save('calendar', 'schedule', { taskId: task.id, assigneeId: 'everyone', startDate: today(db) });
  d.save('now', 'move', { id: task.id, section: 'focus', position: 0 });
  expect(d.view('now').tasks[0]).toMatchObject({
    title: 'Pack boxes',
    remaining_effort_minutes: 90,
    section: 'focus',
    pending: true,
  });
  d.save('now', 'state', { id: task.id, state: 'completed' });
  expect(d.view('completed').tasks[0].title).toBe('Pack boxes');
  d.sync();
  d.expectClean();
  expect(d.view('project', { id }).tasks[0]).toMatchObject({
    state: 'completed',
    details: 'Garage',
    pending: false,
  });
  const real = d.view('completed').tasks[0];
  d.save('completed', 'state', { id: real.id, state: 'open' });
  d.save('project', 'complete', { completed: true }, { id });
  d.sync();
  d.expectClean();
  expect(getNow(undefined, db)[0].section).toBe('focus');
  expect(d.view('projects').completedProjects).toHaveLength(1);
  d.save('project', 'complete', { completed: false }, { id });
  d.save('projects', 'rename', { id, name: 'Moved' });
  d.save('projects', 'delete', { id });
  d.sync();
  d.expectClean();
  expect(getTask(real.id, db)?.project_ids).toEqual([]);
});

test('different fields merge, conflicting drafts survive restart and require a fresh decision', () => {
  const db = fresh(),
    id = createTask({ title: 'Old' }, db);
  const a = device(db),
    b = device(db);
  a.save('backlog', 'edit', { id, title: 'Phone' });
  b.save('backlog', 'edit', { id, title: 'Old', details: 'Desk' });
  a.sync();
  b.sync();
  a.sync();
  expect(getTask(id, db)).toMatchObject({ title: 'Phone', details: 'Desk' });
  a.save('backlog', 'edit', { id, title: 'Local', details: 'Desk' });
  b.save('backlog', 'edit', { id, title: 'Other', details: 'Desk' });
  b.sync();
  a.save('now', 'quickAdd', { title: 'Unrelated' });
  a.sync();
  a.restart();
  expect(a.state.pending).toHaveLength(1);
  expect(getNow(undefined, db)[0].title).toBe('Unrelated');
  const p = a.state.pending[0];
  expect(p).toMatchObject({ problem: 'changed_fields', current: { title: 'Other' } });
  resolvePending(a.state, p.command.operationId, 'mine', next(), 'Resolved');
  updateTask(id, { title: 'Another change' }, db);
  a.sync();
  expect(a.state.pending[0].problem).toBeTruthy();
  resolvePending(a.state, a.state.pending[0].command.operationId, 'mine', next(), 'Final');
  a.sync();
  a.expectClean();
  expect(getTask(id, db)?.title).toBe('Final');
});

test('queue moves, daily hides, personal profiles, dependencies and project order', () => {
  const db = fresh(),
    partner = createProfile('Partner', db);
  const ids = ['First', 'Second', 'Third'].map((title) => createTask({ title }, db));
  const d = device(db);
  const [a, b, c] = ids;
  d.save('backlog', 'move', { taskId: a, anchorId: c, edge: 'before', group: 'unqueued' });
  d.save('backlog', 'dependency', { taskId: a, prerequisiteId: b });
  d.save('backlog', 'createProjectTag', { taskId: a, projectName: 'Work' });
  const project = d.view('projects').projects[0].id;
  d.save('backlog', 'addProject', { taskId: b, projectId: project });
  d.save('project', 'move', { taskId: b, anchorId: a, edge: 'before' }, { id: project });
  d.sync();
  d.expectClean();
  expect(d.view('project', { id: project }).tasks.map((t: Row) => t.id)).toEqual([b, a]);
  expect(d.view('backlog', { state: 'blocked' }).tasks[0].id).toBe(a);
  d.save('backlog', 'schedule', { taskId: b, assigneeId: partner });
  expect(d.view('now', {}, partner).tasks[0].id).toBe(b);
  d.save('now', 'remove', { id: b }, {}, partner);
  expect(d.view('now', {}, partner).tasks).toHaveLength(0);
  d.sync();
  d.expectClean();
  d.setDay(shiftDate(today(db), 1));
  expect(d.view('now', {}, partner).tasks[0].id).toBe(b);
});

test('chore creation and offline midnight preserve dates, rotation and reassignment', () => {
  const db = fresh(),
    partner = createProfile('Partner', db),
    d = device(db);
  const start = today(db),
    tomorrow = shiftDate(start, 1);
  const rule = { startDate: start, interval: 1, frequency: 'daily', weekdays: [], monthDays: [], months: [] };
  d.save('chores', 'create', {
    title: 'Dishes',
    notes: '',
    rule: JSON.stringify(rule),
    assigneeIds: JSON.stringify([1, partner]),
  });
  const due = d.view('now').dueChores[0];
  d.save('now', 'choreComplete', { occurrenceId: due.id, revision: due.revision, completed: true });
  d.restart();
  d.setDay(tomorrow);
  const next = d.view('now', {}, partner).dueChores[0];
  expect(next).toMatchObject({ assignee_id: partner, due_date: tomorrow });
  d.save('chores', 'choreAssign', { occurrenceId: next.id, revision: next.revision, assigneeId: 1 });
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(tomorrow + 'T12:00:00'));
  d.sync();
  d.expectClean();
  expect(new Chores(db).due(null, tomorrow)[0]).toMatchObject({ assignee_id: 1, occurrence_count: 1 });
});

test('deleted tasks can be copied and a restored server quarantines old work', () => {
  const db = fresh(),
    id = createTask({ title: 'Old' }, db),
    d = device(db);
  d.save('backlog', 'edit', { id, title: 'Saved copy' });
  deleteTask(id, db);
  d.sync();
  resolvePending(d.state, d.state.pending[0].command.operationId, 'copy', next());
  d.sync();
  d.expectClean();
  expect(d.view('backlog').tasks[0].title).toBe('Saved copy');
  d.save('now', 'quickAdd', { title: 'Private draft' });
  importData(exportData(db), db);
  const page = pull(db, { since: null });
  if ('error' in page) throw Error('bootstrap failed');
  const state = publish(d.state, { full: true, page: { ...page, capabilities }, records: page.records });
  expect(state.quarantine).toBe(true);
  expect(outgoing(state)).toBeNull();
  expect(state.pending[0].title).toBe('Private draft');
});

test('a late check only rotates the dates the person saw, even after another device accrued more', () => {
  const db = fresh(),
    partner = createProfile('Partner', db),
    start = today(db),
    later = shiftDate(start, 2);
  const chores = new Chores(db);
  chores.create(
    {
      title: 'Daily',
      assigneeIds: [1, partner],
      rule: { frequency: 'daily', interval: 1, startDate: start, weekdays: [], monthDays: [], months: [] },
    },
    start,
  );
  const a = device(db),
    b = device(db);
  for (const d of [a, b]) {
    const o = d.view('now').dueChores[0];
    d.save('now', 'choreComplete', { occurrenceId: o.id, revision: o.revision, completed: true });
  }
  expect(chores.due(null, later)[0].occurrence_count).toBe(3);
  a.sync();
  a.expectClean();
  b.sync();
  b.expectClean();
  expect(chores.due(null, later)).toMatchObject([
    { assignee_id: partner, due_date: shiftDate(start, 1), occurrence_count: 2 },
  ]);
  expect(chores.view(later).completedChores).toMatchObject([{ last_due_date: start, occurrence_count: 1 }]);
});

test('editing a stale open form does not revert other fields changed during a refresh', () => {
  const db = fresh(),
    id = createTask({ title: 'Initial' }, db),
    d = device(db);
  const editBase = JSON.stringify({ title: 'Initial', details: '' });
  updateTask(id, { title: 'Remote' }, db);
  d.sync();
  d.save('backlog', 'edit', { id, title: 'Initial', details: 'Local notes', editBase });
  d.sync();
  d.expectClean();
  expect(getTask(id, db)).toMatchObject({ title: 'Remote', details: 'Local notes' });
  d.save('backlog', 'edit', { id, title: 'Local', details: '', editBase });
  d.sync();
  expect(d.state.pending[0].problem).toBe('changed_fields');
});

test('a conflict follows later server changes until it is resolved', () => {
  const db = fresh(),
    id = createTask({ title: 'Original', duration: '1h' }, db),
    d = device(db);
  d.save('backlog', 'edit', { id, title: 'Draft', duration: '1h' });
  updateTask(id, { title: 'Other' }, db);
  d.sync();
  const stale = review(d.state)[0];
  updateTask(id, { title: 'Newer' }, db);
  d.sync();
  expect(d.state.pending[0].current?.title).toBe('Newer');
  expect(() => resolvePending(d.state, stale.id, 'mine', next(), 'Stale decision', stale.version)).toThrow(
    'changed again',
  );
  deleteTask(id, db);
  d.sync();
  expect(d.state.pending[0].current).toBeUndefined();
  resolvePending(d.state, d.state.pending[0].command.operationId, 'copy', next());
  d.sync();
  d.expectClean();
  expect(d.view('backlog').tasks[0]).toMatchObject({ title: 'Draft', duration_bucket: '1h' });
});

test('restoring a prior cursor preserves the outbox for recovery', () => {
  const db = fresh(),
    early = pull(db, { since: null });
  if ('error' in early) throw Error(early.error);
  createTask({ title: 'Later' }, db);
  const d = device(db);
  d.save('now', 'quickAdd', { title: 'Keep' });
  const next = publish(d.state, { page: { ...early, capabilities }, records: early.records, full: true });
  expect(next.quarantine).toBe(true);
  expect(next.pending[0].title).toBe('Keep');
});

test('midnight order depends on the Schedule, even after an edit changes download order', () => {
  const db = fresh(),
    p = new Planning(db),
    day = today(db);
  const tomorrow = shiftDate(day, 1),
    later = shiftDate(day, 2);
  const [last, a, b, manual, first] = ['Last', 'A', 'B', 'Manual', 'First'].map((title) =>
    createTask({ title }, db),
  );
  p.queue(1, manual);
  p.queue(1, first);
  p.moveBacklog(1, first, manual, 'before', 'queued');
  for (const id of [last, a, b]) p.schedule(id, { startDate: id === last ? later : tomorrow, assigneeId: 1 });
  const warm = device(db);
  updateTask(a, { details: 'Edited after B' }, db);
  warm.sync();
  const cold = device(db);
  const expected = [first, manual, a, b, last];
  for (const d of [cold, warm]) {
    d.restart();
    d.setDay(later);
    for (const view of ['now', 'backlog']) expect(d.view(view).tasks.map((t: Row) => t.id)).toEqual(expected);
  }
  expect(p.view(1, later).now.map((t) => t.taskId)).toEqual(expected);
});

test('returning tasks keep Focus only when space remains, including after offline completion and reopening', () => {
  const db = fresh(),
    p = new Planning(db);
  const [a, b, c, d] = ['A', 'B', 'C', 'D'].map((title) => createTask({ title }, db));
  for (const id of [a, b, c]) p.queue(1, id, { section: 'focus' });
  p.queue(1, d);
  const local = device(db);
  local.save('now', 'state', { id: a, state: 'completed' });
  local.save('now', 'move', { id: d, section: 'focus', position: 0 });
  local.save('completed', 'state', { id: a, state: 'open' });
  local.restart();
  const now = () => local.view('now').tasks.map((t: Row) => [t.id, t.section]);
  const expected = [
    [d, 'focus'],
    [b, 'focus'],
    [c, 'focus'],
    [a, 'also'],
  ];
  expect(now()).toEqual(expected);
  local.sync();
  local.expectClean();
  expect(now()).toEqual(expected);
  local.save('now', 'remove', { id: b });
  local.setDay(shiftDate(today(db), 1));
  expect(now()).toEqual(expected);
});

test('offline assignments retain the order tasks were queued for a different Profile', () => {
  const db = fresh(),
    other = createProfile('Other', db);
  const [a, b] = ['A', 'B'].map((title) => createTask({ title }, db));
  const d = device(db);
  for (const taskId of [b, a]) d.save('backlog', 'schedule', { taskId, assigneeId: other });
  const order = () => d.view('now', {}, other).tasks.map((t: Row) => t.id);
  expect(order()).toEqual([b, a]);
  d.sync();
  d.expectClean();
  expect(order()).toEqual([b, a]);
});

test.each([
  ['remainingHours', '8761'],
  ['remainingHours', '8760.001'],
  ['remainingHours', '-0.001'],
  ['remainingHours', 'NaN'],
  ['leadTimeDays', '-1'],
  ['leadTimeDays', '3651'],
  ['leadTimeDays', '1.5'],
  ['duration', '99h'],
  ['dueAt', '2026-02-30'],
  ['title', ' '],
])('rejects invalid %s (%s) before direct or offline save', (field, value) => {
  const db = fresh(),
    id = createTask({ title: 'Original' }, db),
    d = device(db);
  const edit = { id: String(id), title: 'Draft', [field]: value };
  expect(() => d.save('backlog', 'edit', edit)).toThrow();
  expect(() => executeTask('edit', edit, {}, db)).toThrow();
  expect(d.state.sequence).toBe(0);
  d.expectClean();
  expect(d.view('backlog').tasks[0].title).toBe('Original');
  expect(getTask(id, db)?.title).toBe('Original');
});

test.each([
  ['', null],
  ['0', 0],
  ['1.125', 68],
  ['8760', 525600],
] as const)('direct, local and replayed effort agree for "%s" hours', (hours, minutes) => {
  const db = fresh(),
    direct = createTask({ title: 'A', remainingEffortMinutes: 42 }, db),
    local = createTask({ title: 'B', remainingEffortMinutes: 42 }, db);
  const d = device(db);
  const edit = {
    title: 'Updated',
    remainingHours: hours,
    leadTimeDays: '3650',
    dueAt: '2028-02-29',
    duration: '30m',
  };
  const expected = {
    title: 'Updated',
    remaining_effort_minutes: minutes,
    lead_time_days: 3650,
    due_at: '2028-02-29',
    duration_bucket: '30m',
  };
  executeTask('edit', { id: String(direct), ...edit }, {}, db);
  d.save('backlog', 'edit', { id: local, ...edit });
  expect(d.view('backlog').tasks.find((t: Row) => t.id === local)).toMatchObject(expected);
  d.sync();
  d.expectClean();
  for (const id of [direct, local]) expect(getTask(id, db)).toMatchObject(expected);
});

test('omitting estimates preserves them and an invalid replay cannot bypass the edit rules', () => {
  const db = fresh(),
    id = createTask({ title: 'A', remainingEffortMinutes: 12, leadTimeDays: 3 }, db),
    d = device(db);
  d.save('backlog', 'edit', { id, title: 'Edited' });
  expect(d.view('backlog').tasks[0]).toMatchObject({ remaining_effort_minutes: 12, lead_time_days: 3 });
  const batch = outgoing(d.state)!;
  const malformed = structuredClone(batch.commands);
  malformed[0].action.changes.remaining_effort_minutes = 525601;
  expect(push(db, batch.identity, batch.deviceId, malformed)).toMatchObject({
    results: [{ status: 'rejected' }],
  });
  expect(getTask(id, db)?.title).toBe('A');
  d.sync();
  d.expectClean();
  expect(getTask(id, db)).toMatchObject({ title: 'Edited', remaining_effort_minutes: 12, lead_time_days: 3 });
});

test('a pending Project completion can be reopened after restart without comparing device clocks', () => {
  const db = fresh(),
    id = createProject('Work', db),
    d = device(db);
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2020-04-01T10:00:00Z'));
  d.save('project', 'complete', { completed: true }, { id });
  d.restart();
  d.save('project', 'complete', { completed: false }, { id });
  vi.useRealTimers();
  d.sync();
  d.expectClean();
  expect(getProject(id, db)?.state).toBe('active');
});

test('offline deletes detect new Project members and incoming Task dependencies', () => {
  const db = fresh(),
    project = createProject('Work', db);
  const a = createTask({ title: 'First' }, db),
    b = createTask({ title: 'Second' }, db);
  const d = device(db);
  d.save('projects', 'delete', { id: project });
  d.save('backlog', 'deleteTask', { id: a });
  addTaskProject(b, project, db);
  addDependency(b, a, db);
  d.sync();
  expect(d.state.pending).toHaveLength(2);
  expect(d.state.pending[0].current?.tasks).toHaveLength(1);
  expect(d.state.pending[1].current?.dependencies).toHaveLength(1);
  expect(getProject(project, db)).toBeDefined();
  expect(getTask(a, db)).toBeDefined();
});

test('Keep mine on escaped notes no longer stalls an unrelated Quick add after restart', () => {
  const db = fresh(),
    id = createTask({ title: 'Notes' }, db),
    d = device(db);
  const details = 'A'.repeat(100_000);
  d.save('backlog', 'edit', { id, title: 'Notes', details });
  updateTask(id, { details: '{"a":"a"}\n'.repeat(10_000) }, db);
  d.sync();
  const conflict = review(d.state)[0];
  expect(conflict.problem).toBeTruthy();
  resolvePending(d.state, conflict.id, 'mine', next(), details, conflict.version);
  d.save('now', 'quickAdd', { title: 'Unrelated' });
  d.restart();
  const batch = outgoing(d.state);
  expect(batch?.commands.length).toBe(2);
  expect(Buffer.byteLength(JSON.stringify(batch))).toBeLessThan(251_000);
  d.sync();
  d.expectClean();
  expect(getTask(id, db)?.details === details).toBe(true);
  expect(d.view('now').tasks.map((r: Row) => r.title)).toEqual(['Unrelated']);
});

test('an oversized edit stays reviewable, blocks dependents only and can be shortened', () => {
  const db = fresh(),
    id = createTask({ title: 'Notes', details: '\u0001'.repeat(100_000) }, db),
    d = device(db);
  const details = '\u0002'.repeat(100_000);
  d.save('backlog', 'edit', { id, title: 'Local', details });
  d.save('backlog', 'plan', { taskId: id, planned: true });
  d.save('now', 'quickAdd', { title: 'Independent' });
  d.restart();
  const item = review(d.state)[0];
  expect(item.problem).toMatch(/1 MB/);
  expect(item.editable === details).toBe(true);
  expect(item.canCopy).toBe(false);
  expect(outgoing(d.state)?.commands.map((c) => c.action.title)).toEqual(['Independent']);
  d.sync();
  expect(getTask(id, db)?.title).toBe('Notes');
  expect(getNow(today(db), db, 1).map((t) => t.title)).toEqual(['Independent']);
  expect(outgoing(d.state)).toBeNull();
  expect(d.state.pending).toHaveLength(2);
  resolvePending(d.state, item.id, 'mine', next(), 'Shorter', item.version);
  d.restart();
  d.sync();
  d.expectClean();
  expect(getTask(id, db)).toMatchObject({ title: 'Local', details: 'Shorter' });
  expect(getNow(today(db), db, 1).map((t) => t.title)).toEqual(['Independent', 'Local']);
});

test('a rebased edit can become too large and remains recoverable even on repeat attempts', () => {
  const db = fresh(),
    id = createTask({ title: 'Notes' }, db),
    d = device(db);
  const details = '\u0001'.repeat(100_000);
  d.save('backlog', 'edit', { id, title: 'Notes', details });
  updateTask(id, { details: '\u0002'.repeat(100_000) }, db);
  d.sync();
  for (let i = 0; i < 2; i++) {
    const conflict = review(d.state)[0];
    resolvePending(d.state, conflict.id, 'mine', next(), details, conflict.version);
    d.restart();
    expect(review(d.state)[0].problem).toMatch(/1 MB/);
    expect(outgoing(d.state)).toBeNull();
  }
  const item = review(d.state)[0];
  resolvePending(d.state, item.id, 'mine', next(), 'Short', item.version);
  d.sync();
  d.expectClean();
  expect(getTask(id, db)?.details).toBe('Short');
});

test('pushes count UTF-8, JSON escaping, separators and the envelope at the exact byte limit', () => {
  const db = fresh();
  const ids = Array.from({ length: 5 }, (_, i) => createTask({ title: 'T' + i }, db));
  const d = device(db);
  const details = [
    '😀'.repeat(50_000),
    '草'.repeat(100_000),
    'é'.repeat(100_000),
    '"\n'.repeat(50_000),
    'last',
  ];
  ids.forEach((id, i) => d.save('backlog', 'edit', { id, title: 'T' + i, details: details[i] }));
  const batch = outgoing(d.state)!;
  expect(batch.commands.length).toBe(5);
  const gap = 1_000_000 - Buffer.byteLength(JSON.stringify(batch));
  const last = d.state.pending[4].command.action.changes;
  last.details += 'a'.repeat(gap);
  expect(Buffer.byteLength(JSON.stringify(outgoing(d.state)))).toBe(1_000_000);
  last.details += 'a';
  expect(outgoing(d.state)?.commands.length).toBe(4);
  d.sync();
  d.restart();
  expect(outgoing(d.state)?.commands.length).toBe(1);
  d.sync();
  d.expectClean();
});

test('a push stops at 50 commands and resumes with the next command', () => {
  const d = device(fresh());
  for (let i = 0; i < 51; i++) d.save('projects', 'create', { name: 'P' + i });
  expect(outgoing(d.state)?.commands.length).toBe(50);
  d.sync();
  expect(outgoing(d.state)?.commands.map((c) => c.action.name)).toEqual(['P50']);
  d.sync();
  d.expectClean();
});

test('Save as new recovers all edits once, even after a lost acknowledgement', () => {
  const db = fresh(),
    id = createTask({ title: 'Original', remainingEffortMinutes: 70 }, db),
    d = device(db);
  d.save('backlog', 'edit', { id, title: 'First', details: 'Notes', duration: '30m', leadTimeDays: 3 });
  d.restart();
  d.save('backlog', 'edit', {
    id,
    title: 'Final',
    details: 'Final notes',
    duration: '1h',
    dueAt: '2028-02-29',
  });
  deleteTask(id, db);
  d.sync();
  d.restart();
  const items = review(d.state);
  expect(items).toHaveLength(1);
  const [item] = items;
  expect(item).toMatchObject({ editable: 'Final', canCopy: true });
  expect(item.local).toContain('Final notes');
  d.save('now', 'quickAdd', { title: 'Unrelated' });
  resolvePending(d.state, item.id, 'copy', next(), item.editable, item.version);
  const expected = {
    title: 'Final',
    details: 'Final notes',
    duration_bucket: '1h',
    due_at: '2028-02-29',
    remaining_effort_minutes: 70,
    lead_time_days: 3,
  };
  expect(d.view('backlog').tasks).toContainEqual(expect.objectContaining(expected));
  const sent = outgoing(d.state)!;
  expect(sent.commands.map((c) => c.action.kind)).toEqual(['createTask', 'createTask']);
  push(db, sent.identity, sent.deviceId, sent.commands);
  d.restart();
  d.sync();
  d.expectClean();
  expect(d.view('backlog').tasks).toHaveLength(2);
  expect(d.view('backlog').tasks).toContainEqual(expect.objectContaining(expected));
  expect(d.view('now').tasks.map((t: Row) => t.title)).toEqual(['Unrelated']);
});

test('a reviewed correction wins over consecutive edits and preserves explicit clears', () => {
  const db = fresh(),
    id = createTask({ title: 'Task', remainingEffortMinutes: 15 }, db),
    d = device(db);
  d.save('backlog', 'edit', { id, title: 'Task', details: 'First' });
  d.save('backlog', 'edit', { id, title: 'Task', details: 'Second', remainingHours: '' });
  deleteTask(id, db);
  d.sync();
  const [item] = review(d.state);
  expect(item.editable).toBe('Second');
  resolvePending(d.state, item.id, 'copy', next(), 'Reviewed notes', item.version);
  d.sync();
  d.expectClean();
  expect(d.view('backlog').tasks).toMatchObject([
    { title: 'Task', details: 'Reviewed notes', remaining_effort_minutes: null },
  ]);
});

test.each([true, false])(
  'queued work, Project links and prerequisites follow a recovered Task (queue first %s)',
  (queueFirst) => {
    const db = fresh(),
      id = createTask({ title: 'Original' }, db),
      other = createTask({ title: 'Dependent' }, db),
      projectId = createProject('Work', db),
      d = device(db);
    const queue = () => d.save('backlog', 'plan', { taskId: id, planned: true });
    if (queueFirst) queue();
    d.save('backlog', 'edit', { id, title: 'First' });
    d.save('backlog', 'addProject', { taskId: id, projectId });
    d.save('backlog', 'edit', { id, title: 'Final' });
    d.save('backlog', 'dependency', { taskId: other, prerequisiteId: id });
    if (!queueFirst) queue();
    deleteTask(id, db);
    d.sync();
    expect(review(d.state)).toHaveLength(1);
    const item = review(d.state).find((r) => r.canCopy)!;
    expect(item?.problem).toBeTruthy();
    resolvePending(d.state, item.id, 'copy', next(), 'Reviewed', item.version, next);
    d.restart();
    expect(d.view('now').tasks.map((r: Row) => r.title)).toEqual(['Reviewed']);
    d.sync();
    d.expectClean();
    expect(d.view('project', { id: projectId }).tasks).toMatchObject([{ title: 'Reviewed' }]);
    expect(getNow(today(db), db, 1).map((t) => t.title)).toEqual(['Reviewed']);
    expect(d.view('backlog').taskMeta[other].prerequisites).toMatchObject([{ title: 'Reviewed' }]);
  },
);

test('a pending deletion cannot erase the recovered Task without explicit review', () => {
  const db = fresh(),
    id = createTask({ title: 'Old' }, db),
    d = device(db);
  d.save('backlog', 'edit', { id, title: 'Draft' });
  d.save('backlog', 'deleteTask', { id });
  deleteTask(id, db);
  d.sync();
  const [item] = review(d.state);
  resolvePending(d.state, item.id, 'copy', next(), item.editable, item.version, next);
  expect(d.view('backlog').tasks).toMatchObject([{ title: 'Draft' }]);
  expect(outgoing(d.state)?.commands.length).toBe(1);
  d.sync();
  d.restart();
  const [ambiguous] = review(d.state);
  expect(ambiguous).toMatchObject({ verb: 'deleteTask', problem: expect.stringMatching(/review/i) });
  expect(d.view('backlog').tasks).toMatchObject([{ title: 'Draft' }]);
  resolvePending(d.state, ambiguous.id, 'server', next(), undefined, ambiguous.version);
  d.sync();
  d.expectClean();
  expect(d.view('backlog').tasks).toMatchObject([{ title: 'Draft' }]);
});

test('Use server discards the reviewed series of edits without creating another conflict', () => {
  const db = fresh(),
    id = createTask({ title: 'Old' }, db),
    d = device(db);
  d.save('backlog', 'edit', { id, title: 'A' });
  d.save('backlog', 'edit', { id, title: 'B' });
  deleteTask(id, db);
  d.sync();
  const [item] = review(d.state);
  resolvePending(d.state, item.id, 'server', next(), undefined, item.version);
  d.sync();
  d.expectClean();
  expect(d.view('backlog').tasks).toEqual([]);
});

test('edits to a pending creation are never mistaken for a deleted Task', () => {
  const d = device(fresh());
  d.save('backlog', 'create', { title: 'Local' });
  const id = d.view('backlog').tasks[0].id;
  d.save('backlog', 'edit', { id, title: 'First' });
  d.save('backlog', 'edit', { id, title: 'Final' });
  d.restart();
  expect(review(d.state).some((r) => r.canCopy || r.problem)).toBe(false);
  d.sync();
  d.expectClean();
  expect(d.view('backlog').tasks).toMatchObject([{ title: 'Final' }]);
});

test('a stale or invalid recovery decision leaves every original edit available', () => {
  const db = fresh(),
    id = createTask({ title: 'Old' }, db),
    d = device(db);
  d.save('backlog', 'edit', { id, title: 'First' });
  updateTask(id, { title: 'Other' }, db);
  d.sync();
  const [stale] = review(d.state);
  d.save('backlog', 'edit', { id, title: 'Final' });
  deleteTask(id, db);
  d.sync();
  const before = JSON.stringify(d.state);
  const [item] = review(d.state);
  expect(() => resolvePending(d.state, stale.id, 'copy', next(), stale.editable, stale.version)).toThrow(
    'changed again',
  );
  expect(() => resolvePending(d.state, item.id, 'copy', next(), ' ', item.version)).toThrow(
    'Title is required',
  );
  expect(JSON.stringify(d.state)).toBe(before);
  expect(item.editable).toBe('Final');
});

test.each([false, true])(
  'same-day pause and resume never recounts a chore (already completed %s)',
  (completed) => {
    const db = fresh(),
      other = createProfile('Partner', db),
      chores = new Chores(db);
    const day = today(db),
      tomorrow = shiftDate(day, 1);
    const id = chores.create(
      {
        title: 'Dishes',
        assigneeIds: [1, other],
        rule: { startDate: day, frequency: 'daily', interval: 1, weekdays: [], months: [], monthDays: [] },
      },
      day,
    );
    const d = device(db);
    if (completed) {
      const o = d.view('now').dueChores[0];
      d.save('now', 'choreComplete', { occurrenceId: o.id, revision: o.revision, completed: true });
    }
    for (const active of [false, true, false, true]) {
      const c = d.view('chores').chores[0];
      d.save('chores', 'active', { id, active, revision: c.revision });
      d.restart();
      expect(d.view('chores').dueChores).toMatchObject(
        completed ? [] : [{ assignee_id: 1, occurrence_count: 1 }],
      );
    }
    d.sync();
    d.expectClean();
    expect(chores.due(null, day)).toMatchObject(completed ? [] : [{ assignee_id: 1, occurrence_count: 1 }]);
    d.setDay(tomorrow);
    for (const due of [d.view('chores').dueChores, chores.due(null, tomorrow)]) {
      expect(due).toMatchObject([
        { assignee_id: completed ? other : 1, occurrence_count: completed ? 1 : 2, last_due_date: tomorrow },
      ]);
    }
  },
);

test('offline resume skips paused dates and undo restores the original turn', () => {
  const db = fresh(),
    other = createProfile('Partner', db),
    chores = new Chores(db);
  const day = today(db),
    later = shiftDate(day, 5);
  const id = chores.create(
    {
      title: 'Dishes',
      assigneeIds: [1, other],
      rule: { startDate: day, frequency: 'daily', interval: 1, weekdays: [], months: [], monthDays: [] },
    },
    day,
  );
  const d = device(db);
  d.save('chores', 'active', { id, active: false, revision: 0 });
  d.setDay(later);
  d.save('chores', 'active', { id, active: true, revision: 1 });
  const due = d.view('now').dueChores[0];
  expect(due).toMatchObject({ occurrence_count: 2, last_due_date: later, assignee_id: 1 });
  d.save('now', 'choreComplete', { occurrenceId: due.id, revision: due.revision, completed: true });
  const done = d.view('chores').completedChores[0];
  d.save('chores', 'choreComplete', { occurrenceId: done.id, revision: done.revision, completed: false });
  d.restart();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(later + 'T12:00:00'));
  d.sync();
  d.expectClean();
  expect(chores.due(null, later)).toMatchObject([{ occurrence_count: 2, assignee_id: 1 }]);
  const open = d.view('now').dueChores[0];
  d.save('now', 'choreComplete', { occurrenceId: open.id, revision: open.revision, completed: true });
  d.setDay(shiftDate(later, 1));
  expect(d.view('now', {}, other).dueChores).toMatchObject([{ assignee_id: other, occurrence_count: 1 }]);
});

test('incremental Task history matches a fresh copy after Schedule and Project changes', () => {
  const db = fresh(),
    id = createTask({ title: 'Meeting' }, db),
    project = createProject('Work', db),
    day = today(db);
  const other = createTask({ title: 'Prepare' }, db);
  const d = device(db);
  const task = Object.values(d.state.records).find((r) => r.kind === 'tasks' && r.value?.id === id)!;
  new Planning(db).schedule(id, { startDate: day, assigneeId: 1 });
  addTaskProject(id, project, db);
  addDependency(id, other, db);
  d.sync();
  d.restart();
  const meta = () => d.view('backlog').taskMeta[id];
  expect(meta().history.map((h: Row) => h.event_type)).toEqual(['project_added', 'scheduled', 'created']);
  expect(meta()).toEqual(device(db).view('backlog').taskMeta[id]);
  d.save('backlog', 'state', { id, state: 'completed' });
  removeTaskProject(id, project, db);
  d.sync();
  d.expectClean();
  expect(getTask(id, db)?.state).toBe('completed');
  expect(meta().history.map((h: Row) => h.event_type)).toContain('project_removed');
  expect(meta()).toEqual(device(db).view('backlog').taskMeta[id]);
  expect(d.state.records[task.publicId].revision).toBeGreaterThan(task.revision);
});

test('offline project summaries and task details agree after replay, completion and a daily hide', () => {
  const db = fresh(),
    partner = createProfile('Partner', db),
    work = createProject('Work', db),
    home = createProject('home', db);
  const ship = createTask({ title: 'Ship', projectId: work }, db);
  const pack = createTask({ title: 'Pack', projectId: home }, db);
  addDependency(ship, pack, db);
  const d = device(db);
  d.save('backlog', 'addProject', { taskId: ship, projectId: home });
  d.save('backlog', 'schedule', { taskId: ship, assigneeId: partner });
  d.restart();
  expect(d.view('projects').projects).toMatchObject([
    { id: home, open_count: 2, blocked_count: 1, next_task: 'Pack' },
    { id: work, open_count: 1, blocked_count: 1, next_task: null },
  ]);
  const detail = d.view('project', { id: home });
  expect(detail.tasks).toMatchObject([
    { id: pack },
    { id: ship, project_ids: [work, home], project_names: ['home', 'Work'], otherQueueOwner: 'Partner' },
  ]);
  expect(detail.taskMeta[pack].dependents).toMatchObject([{ title: 'Ship' }]);
  expect(detail.taskMeta[ship].prerequisites).toMatchObject([{ title: 'Pack', state: 'open' }]);
  d.save('now', 'remove', { id: ship }, {}, partner);
  d.save('backlog', 'state', { taskId: pack, state: 'completed' });
  d.restart();
  const updated = d.view('backlog', { project: String(home) });
  expect(updated.tasks).toMatchObject([{ id: ship, blocked: 0, otherQueueOwner: undefined }]);
  expect(updated.taskMeta[ship].prerequisites).toMatchObject([{ state: 'completed' }]);
  expect(d.view('projects').projects[0]).toMatchObject({
    open_count: 1,
    completed_count: 1,
    blocked_count: 0,
    next_task: 'Ship',
  });
  d.sync();
  d.expectClean();
  d.setDay(shiftDate(today(db), 1));
  expect(d.view('project', { id: work }).tasks[0].otherQueueOwner).toBe('Partner');
});

test('a stale view cannot edit a replacement plan with the same cursor and numeric IDs', () => {
  const old = fresh(),
    db = fresh();
  createTask({ title: 'Buy milk' }, old);
  const id = createTask({ title: 'Cancel trip' }, db);
  const previous = device(old),
    current = device(db);
  expect(previous.state.cursor).toBe(current.state.cursor);
  const screen = snapshot(previous.state, today(old), 'backlog');
  const fields = { id, state: 'completed', planId: screen.planId };
  expect(() => current.save('backlog', 'state', fields)).toThrow(/plan changed/i);
  expect(() => executeTask('state', { ...fields, id: String(id) }, { profileId: 1 }, db)).toThrow(
    /plan changed/i,
  );
  current.expectClean();
  expect(getTask(id, db)?.state).toBe('open');
});

test('a Task keeps its draft identity across renumbering and rejects another Task key', () => {
  const db = fresh(),
    d = device(db);
  d.save('backlog', 'create', { title: 'New' });
  const temporary = d.view('backlog').tasks[0];
  d.sync();
  const confirmed = d.view('backlog').tasks[0];
  expect(confirmed.id).not.toBe(temporary.id);
  expect(getBacklog({}, db)[0].key).toBe(temporary.key);
  expect(confirmed.key).toBe(temporary.key);
  expect(() => d.save('backlog', 'state', { id: confirmed.id, state: 'completed', taskKey: next() })).toThrow(
    /task changed/i,
  );
  d.save('backlog', 'edit', { id: temporary.id, taskKey: temporary.key, title: 'Renumbered' });
  d.sync();
  d.expectClean();
  expect(getTask(confirmed.id, db)?.title).toBe('Renumbered');
});

test('editing a title twice still works after trimming a padded first entry', () => {
  const db = fresh();
  const id = String(createTask({ title: 'Task' }, db));
  const edit = (title: string, before: string) =>
    executeTask('edit', { id, title, editBase: JSON.stringify({ title: before }) }, { profileId: 1 }, db);
  edit(' Padded ', 'Task');
  edit('Final', ' Padded ');
  expect(getTask(Number(id), db)?.title).toBe('Final');
});

test.each(['direct', 'offline'])('%s Task editors treat multipart line endings as the same text', (mode) => {
  const db = fresh(),
    id = String(createTask({ title: 'Old' }, db));
  const old = { title: 'Old\r\nTitle', details: 'Old\r\nText' };
  db.prepare('UPDATE tasks SET title=?,details=? WHERE id=?').run(old.title, old.details, id);
  const d = device(db);
  const edit = (fields: Record<string, string>) => {
    if (mode === 'direct') executeTask('edit', { id, ...fields }, { profileId: 1 }, db);
    else {
      d.save('backlog', 'edit', { id, ...fields });
      d.sync();
      d.expectClean();
    }
  };
  const displayed = { title: 'Old\nTitle', details: 'Old\nText' };
  edit({ ...displayed, duration: '15m', editBase: JSON.stringify(old) });
  expect(getTask(Number(id), db)).toMatchObject({ ...old, duration_bucket: '15m' });
  edit({ title: 'New\r\nTitle', details: 'New\r\nText', editBase: JSON.stringify(displayed) });
  const next = { title: 'New\nTitle', details: 'New\nText' };
  edit({ ...next, details: 'New\r\nNotes', editBase: JSON.stringify(next) });
  expect(getTask(Number(id), db)).toMatchObject({ title: next.title, details: 'New\nNotes' });
});

test('direct and synced Task editors preserve independent fields and reject competing edits', () => {
  const db = fresh(),
    id = String(createTask({ title: 'Original', duration: '1h', leadTimeDays: 5 }, db));
  const original = { title: 'Original', details: '', duration: '1h' };
  const fields = { id, ...original, details: 'Local', editBase: JSON.stringify(original) };
  updateTask(Number(id), { title: 'Remote', duration: '15m' }, db);
  const edit = (f: Record<string, string>) => executeTask('edit', f, { profileId: 1 }, db);
  edit(fields);
  expect(getTask(Number(id), db)).toMatchObject({
    title: 'Remote',
    duration_bucket: '15m',
    details: 'Local',
    lead_time_days: 5,
  });
  const cursor = pull(db, { since: null });
  edit(fields);
  expect(pull(db, { since: null })).toEqual(cursor);
  expect(() => edit({ ...fields, title: 'Mine' })).toThrow(/changed/i);
  expect(getTask(Number(id), db)?.title).toBe('Remote');
  edit({ id, title: 'Legacy', details: '', duration: '' });
  expect(getTask(Number(id), db)).toMatchObject({
    title: 'Legacy',
    duration_bucket: null,
    details: '',
    lead_time_days: 5,
  });
});

test.each(['edit', 'link'])(
  'Completion after a pending %s cannot silently reverse a remote reopen',
  (prior) => {
    const db = fresh(),
      id = createTask({ title: 'Buy' }, db),
      projectId = createProject('Home', db),
      d = device(db);
    if (prior === 'edit') d.save('backlog', 'edit', { id, title: 'Buy eggs' });
    else d.save('backlog', 'addProject', { taskId: id, projectId });
    d.save('backlog', 'state', { id, state: 'completed' });
    const planning = new Planning(db);
    planning.setState(id, 'completed', 1);
    planning.setState(id, 'open', 1);
    for (let i = 0; i < 24; i++)
      db.prepare("INSERT INTO events(entity_type,entity_id,event_type) VALUES('task',?,'log')").run(id);
    d.restart();
    d.sync();
    expect(getTask(id, db)?.state).toBe('open');
    const [item] = review(d.state);
    expect(item.problem).toBeTruthy();
    resolvePending(d.state, item.id, 'mine', next(), undefined, item.version);
    d.sync();
    d.expectClean();
    expect(getTask(id, db)?.state).toBe('completed');
  },
);

test('a Completion decision only applies to the Task revision shown during review', () => {
  const db = fresh(),
    id = createTask({ title: 'Buy' }, db),
    d = device(db);
  d.save('backlog', 'state', { id, state: 'completed' });
  updateTask(id, { title: 'Check first' }, db);
  d.sync();
  const [old] = review(d.state);
  expect(old.server).toContain('Check first');
  updateTask(id, { title: 'Wait' }, db);
  d.sync();
  expect(() => resolvePending(d.state, old.id, 'mine', next(), undefined, old.version)).toThrow(
    /changed again/i,
  );
  const [current] = review(d.state);
  expect(current.server).toContain('Wait');
  resolvePending(d.state, current.id, 'mine', next(), undefined, current.version);
  d.sync();
  d.expectClean();
  expect(getTask(id, db)?.state).toBe('completed');
});

test('overnight Queue up preserves a future Schedule advanced yesterday and its Completion', () => {
  const db = fresh(),
    id = createTask({ title: 'Pack' }, db),
    day = today(db),
    yesterday = shiftDate(day, -1);
  const planning = new Planning(db);
  planning.schedule(id, { startDate: shiftDate(day, 2), assigneeId: 1 });
  const d = device(db);
  d.setDay(yesterday);
  d.save('backlog', 'plan', { taskId: id, planned: true });
  d.save('now', 'state', { id, state: 'completed' });
  d.restart();
  d.setDay(day);
  const batch = outgoing(d.state)!;
  push(db, batch.identity, batch.deviceId, batch.commands);
  d.sync();
  d.expectClean();
  expect(getTask(id, db)).toMatchObject({ state: 'completed', start_date: yesterday });
  expect(db.prepare('SELECT day_date FROM task_completions WHERE task_id=?').all(id)).toEqual([
    { day_date: yesterday },
  ]);
});

test('delayed Queue up clears only its own dismissal and keeps current personal order', () => {
  const db = fresh(),
    id = createTask({ title: 'Pack' }, db),
    day = today(db),
    yesterday = shiftDate(day, -1);
  const planning = new Planning(db);
  planning.schedule(id, { startDate: yesterday, assigneeId: 1 });
  planning.hide(1, id, yesterday);
  const d = device(db);
  d.setDay(yesterday);
  d.save('backlog', 'plan', { taskId: id, planned: true });
  planning.hide(1, id, day);
  for (const title of ['A', 'B']) planning.queue(1, createTask({ title }, db));
  const before = planning.view(1, day);
  d.setDay(day);
  d.sync();
  d.expectClean();
  expect(planning.view(1, day)).toEqual(before);
  expect(db.prepare('SELECT hide_date FROM task_day_hides WHERE task_id=?').all(id)).toEqual([
    { hide_date: day },
  ]);
});

function rotatingChore(db: Sqlite) {
  const day = today(db),
    partner = createProfile('Partner', db),
    chores = new Chores(db);
  const id = chores.create(
    {
      title: 'Dishes',
      assigneeIds: [1, partner],
      rule: { frequency: 'daily', interval: 1, startDate: day, weekdays: [], months: [], monthDays: [] },
    },
    day,
  );
  return { day, id, chores };
}

function checkDishes(d: ReturnType<typeof device>, completed = true) {
  const o = d.view('chores')[completed ? 'dueChores' : 'completedChores'][0];
  d.save('chores', 'choreComplete', { occurrenceId: o.id, revision: o.revision, completed });
}

test.each([5, 7])(
  'peer sync on day +%i counts only active dates and preserves dates after the offline check',
  (days) => {
    const db = fresh(),
      { day, id, chores } = rotatingChore(db),
      d = device(db);
    d.save('chores', 'active', { id, active: false, revision: 0 });
    d.setDay(shiftDate(day, 5));
    d.save('chores', 'active', { id, active: true, revision: 1 });
    expect(d.view('now').dueChores[0].occurrence_count).toBe(2);
    checkDishes(d);
    const later = shiftDate(day, days);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(later + 'T12:00:00'));
    device(db);
    d.sync();
    d.restart();
    d.expectClean();
    expect(chores.view(later).completedChores).toMatchObject([
      { occurrence_count: 2, last_due_date: shiftDate(day, 5), assignee_id: 1 },
    ]);
    expect(d.view('chores').completedChores).toHaveLength(1);
    expect(chores.due(null, later)).toMatchObject(
      days === 5 ? [] : [{ assignee_id: 2, occurrence_count: days - 5, due_date: shiftDate(day, 6) }],
    );
  },
);

test('an intervening Chore undo requires review before a delayed check can rotate again', () => {
  const db = fresh(),
    { day, chores } = rotatingChore(db),
    a = device(db),
    b = device(db);
  checkDishes(a);
  checkDishes(b);
  b.sync();
  checkDishes(b, false);
  b.sync();
  a.sync();
  expect(chores.due(null, day)).toHaveLength(1);
  const item = review(a.state)[0];
  expect(item.problem).toBeTruthy();
  resolvePending(a.state, item.id, 'mine', next(), undefined, item.version);
  a.sync();
  a.expectClean();
  expect(chores.view(day).completedChores).toHaveLength(1);
});

test('a missing Project returns the Projects list after deletion or discarding a duplicate', () => {
  const db = fresh(),
    id = createProject('Gone', db),
    d = device(db);
  const detail = (id: number) => snapshot(d.state, today(db), 'project', { id });
  expect(detail(id).redirect).toBeUndefined();
  deleteProject(id, db);
  d.sync();
  expect(detail(id)).toMatchObject({ redirect: 'projects', data: { projects: [] } });
  d.save('projects', 'create', { name: 'Work' });
  const temporary = d.view('projects').projects[0].id;
  createProject('Work', db);
  d.sync();
  const issue = review(d.state)[0];
  resolvePending(d.state, issue.id, 'server', next(), undefined, issue.version);
  d.restart();
  expect(detail(temporary)).toMatchObject({ redirect: 'projects', data: { projects: [{ name: 'Work' }] } });
  expect(() => snapshot({ ...d.state, records: {} }, today(db), 'project', { id })).toThrow(/profiles/);
});

test.each(['delete', 'complete'])('recover a draft and its follow-up actions after Project %s', (mode) => {
  const db = fresh(),
    source = createProject('Work', db),
    other = createProject('Home', db),
    d = device(db);
  d.save('project', 'create', { title: 'Pack' }, { id: source });
  const task = d.view('project', { id: source }).tasks[0];
  d.save('backlog', 'edit', { id: task.id, title: 'Pack bags', details: 'Passport' });
  d.save('backlog', 'plan', { taskId: task.id, planned: true });
  if (mode === 'delete') deleteProject(source, db);
  else setProjectCompleted(source, true, db);
  d.sync();
  d.restart();
  expect(d.view('now').tasks[0]).toMatchObject({ title: 'Pack bags', project_ids: [] });
  const issue = review(d.state)[0];
  expect(issue.projectOptions).toMatchObject([{ name: 'Home' }]);
  expect(() => resolvePending(d.state, issue.id, 'mine', next(), undefined, issue.version)).toThrow();
  expect(() => resolvePending(d.state, issue.id, 'rehome', next(), next(), issue.version)).toThrow(
    /active project/,
  );
  const destination = mode === 'delete' ? '' : issue.projectOptions![0].key;
  resolvePending(d.state, issue.id, 'rehome', next(), destination, issue.version);
  const sent = outgoing(d.state)!;
  push(db, sent.identity, sent.deviceId, sent.commands); // Lost response
  d.restart();
  d.sync();
  d.expectClean();
  expect(d.view('now').tasks).toMatchObject([
    { key: task.key, title: 'Pack bags', details: 'Passport', project_ids: destination ? [other] : [] },
  ]);
  expect(getBacklog({}, db)).toHaveLength(1);
});

test.each([true, false])(
  'a Project rename compares the name at open even if a refresh ran first (%s)',
  (refresh) => {
    const db = fresh(),
      id = createProject('Work', db),
      d = device(db);
    renameProject(id, 'Remote', db);
    if (refresh) d.sync();
    d.save('projects', 'rename', { id, name: 'Local', baseName: 'Work' });
    d.sync();
    expect(getProject(id, db)?.name).toBe('Remote');
    const issue = review(d.state)[0];
    expect(issue).toMatchObject({ base: 'Work', editable: 'Local', problem: 'changed name' });
    resolvePending(d.state, issue.id, 'mine', next(), 'Reviewed', issue.version);
    d.sync();
    d.expectClean();
    expect(getProject(id, db)?.name).toBe('Reviewed');
  },
);

test.each([9, 10, 51])(
  'after %i edits a Project link still waits for its Project across batches',
  (edits) => {
    const db = fresh(),
      task = createTask({ title: 'Ship' }, db),
      d = device(db);
    d.save('projects', 'create', { name: 'Work' });
    const projectId = d.view('projects').projects[0].id;
    createProject('Work', db);
    for (let i = 1; i <= edits; i++) d.save('backlog', 'edit', { id: task, title: 'Ship ' + i });
    d.save('backlog', 'addProject', { taskId: task, projectId });
    d.save('now', 'quickAdd', { title: 'Unrelated' });
    d.restart();
    d.sync();
    d.sync();
    expect(getNow(undefined, db)[0].title).toBe('Unrelated');
    expect(getTask(task, db)).toMatchObject({ title: 'Ship ' + edits, project_ids: [] });
    const conflicts = review(d.state).filter((p) => p.problem);
    expect(conflicts.map((p) => p.verb)).toEqual(['createProject']);
    const [issue] = conflicts;
    resolvePending(d.state, issue.id, 'mine', next(), 'Other', issue.version);
    d.restart();
    d.sync();
    d.expectClean();
    expect(d.view('project', { id: projectId }).tasks).toMatchObject([{ id: task }]);
  },
);

test('discarding an oversized edit retains the prior unsynced prerequisite', () => {
  const db = fresh(),
    id = createTask({ title: 'Old', details: '\u0001'.repeat(100_000) }, db),
    d = device(db);
  d.save('backlog', 'edit', { id, title: 'Local', details: '\u0001'.repeat(100_000) });
  d.save('backlog', 'edit', { id, title: 'Local', details: '\u0002'.repeat(100_000) });
  d.save('backlog', 'plan', { taskId: id, planned: true });
  const issue = review(d.state).find((item) => item.problem)!;
  expect(issue.problem).toMatch(/1 MB/);
  resolvePending(d.state, issue.id, 'server', next(), undefined, issue.version);
  updateTask(id, { title: 'Remote' }, db);
  d.restart();
  d.sync();
  expect(getNow(undefined, db)).toHaveLength(0);
  const conflict = review(d.state).find((item) => item.problem)!;
  resolvePending(d.state, conflict.id, 'mine', next(), 'Resolved', conflict.version);
  d.sync();
  d.expectClean();
  expect(getNow(undefined, db)).toMatchObject([{ title: 'Resolved' }]);
});

test.each(['direct', 'after edit'])('deletion (%s) must be reviewed after every remote reopening', (mode) => {
  const db = fresh(),
    id = createTask({ title: 'Pack' }, db),
    d = device(db),
    planning = new Planning(db);
  const reopen = () => {
    planning.setState(id, 'completed', 1);
    planning.setState(id, 'open', 1);
  };
  if (mode === 'after edit') d.save('backlog', 'edit', { id, title: 'Pack bags' });
  d.save('backlog', 'deleteTask', { id });
  reopen();
  d.sync();
  d.restart();
  expect(getTask(id, db)?.state).toBe('open');
  expect(d.view('backlog').tasks).toMatchObject([{ id }]);
  const [old] = review(d.state);
  expect(old.problem).toBeTruthy();
  reopen();
  d.sync();
  expect(() => resolvePending(d.state, old.id, 'mine', next(), undefined, old.version)).toThrow(
    /changed again/,
  );
  const [current] = review(d.state);
  resolvePending(d.state, current.id, 'mine', next(), undefined, current.version);
  reopen();
  d.sync();
  expect(getTask(id, db)).toBeDefined();
  const [latest] = review(d.state);
  resolvePending(d.state, latest.id, 'mine', next(), undefined, latest.version);
  d.sync();
  d.expectClean();
  expect(getTask(id, db)).toBeUndefined();
});

test('local edits followed by deletion still sync without competing changes', () => {
  const db = fresh(),
    id = createTask({ title: 'Pack' }, db),
    d = device(db);
  d.save('backlog', 'edit', { id, title: 'Ready' });
  d.save('backlog', 'deleteTask', { id });
  d.sync();
  d.expectClean();
  expect(getTask(id, db)).toBeUndefined();
});

test('deleted author keeps Quick add as a draft until a new author explicitly submits it', () => {
  const db = fresh(),
    sam = createProfile('Sam', db),
    alex = createProfile('Alex', db),
    d = device(db);
  d.state.profileId = sam;
  d.save('now', 'quickAdd', { title: 'Pack' }, {}, sam);
  d.save('now', 'quickAdd', { title: 'Independent' });
  deleteProfile(sam, 'Sam', db);
  d.sync();
  d.restart();
  expect(getBacklog({}, db).map((t) => t.title)).toEqual(['Independent']);
  expect(d.view('backlog').tasks.find((t: Row) => t.title === 'Pack')).toMatchObject({
    pending: true,
    creator_id: null,
    queued: false,
  });
  const [item] = review(d.state);
  expect(item.person).toBe('Sam');
  expect(item.profileChoice?.role).toBe('author');
  expect(() => resolvePending(d.state, item.id, 'mine', next(), 'Pack', item.version)).toThrow();
  const author = item.profileChoice!.options.find((p) => p.name === 'Alex')!;
  resolvePending(d.state, item.id, 'author', next(), author.key, item.version);
  const sent = outgoing(d.state)!;
  push(db, sent.identity, sent.deviceId, sent.commands);
  d.restart();
  d.sync();
  d.expectClean();
  expect(getNow(undefined, db, alex)).toMatchObject([{ title: 'Pack', creator_id: alex }]);
  expect(getNow(undefined, db, 1).map((t) => t.title)).toEqual(['Independent']);
});

test('a removed author and assignee each require an explicit choice', () => {
  const db = fresh(),
    sam = createProfile('Sam', db),
    alex = createProfile('Alex', db),
    id = createTask({ title: 'Ship' }, db),
    d = device(db);
  d.save('calendar', 'schedule', { taskId: id, assigneeId: alex, startDate: today(db) }, {}, sam);
  deleteProfile(sam, 'Sam', db);
  deleteProfile(alex, 'Alex', db);
  d.sync();
  const [author] = review(d.state);
  const key = author.profileChoice!.options[0].key;
  resolvePending(d.state, author.id, 'author', next(), key, author.version);
  d.restart();
  expect(outgoing(d.state)).toBeFalsy();
  const [assignment] = review(d.state);
  expect(assignment.profileChoice!.role).toBe('assignee');
  resolvePending(d.state, assignment.id, 'assignee', next(), 'everyone', assignment.version);
  d.sync();
  d.expectClean();
  expect(getNow(undefined, db)).toMatchObject([{ id, assignee_id: null }]);
});

test('a missing assignee requires a live replacement and keeps the intended date', () => {
  const db = fresh(),
    id = createTask({ title: 'Pack' }, db),
    sam = createProfile('Sam', db),
    alex = createProfile('Alex', db),
    d = device(db),
    startDate = shiftDate(today(db), 3);
  d.save('calendar', 'schedule', { taskId: id, assigneeId: sam, startDate });
  deleteProfile(sam, 'Sam', db);
  d.sync();
  d.restart();
  const [item] = review(d.state);
  expect(item.local).toContain('Sam');
  expect(item.local).not.toMatch(/[0-9a-f]{32}/);
  const replacement = item.profileChoice!.options.find((p) => p.name === 'Alex')!;
  deleteProfile(alex, 'Alex', db);
  d.sync();
  expect(() => resolvePending(d.state, item.id, 'assignee', next(), replacement.key, item.version)).toThrow();
  expect(getTask(id, db)?.start_date).toBeNull();
  const [current] = review(d.state);
  const chosen = current.profileChoice!.options.find((p) => p.name === 'Default')!;
  resolvePending(d.state, current.id, 'assignee', next(), chosen.key, current.version);
  d.sync();
  d.expectClean();
  expect(getTask(id, db)).toMatchObject({ start_date: startDate, assignee_id: 1 });
});

test('replacing a removed member of a Chore rotation preserves its order', () => {
  const db = fresh(),
    sam = createProfile('Sam', db),
    alex = createProfile('Alex', db),
    d = device(db);
  const rule = {
    startDate: today(db),
    interval: 1,
    frequency: 'daily',
    weekdays: [],
    months: [],
    monthDays: [],
  };
  d.save('chores', 'create', {
    title: 'Dishes',
    notes: '',
    rule: JSON.stringify(rule),
    assigneeIds: JSON.stringify([1, sam]),
  });
  deleteProfile(sam, 'Sam', db);
  d.sync();
  const [item] = review(d.state);
  const choice = item.profileChoice!;
  expect(choice.options.map((p) => p.name)).not.toContain('Default');
  resolvePending(
    d.state,
    item.id,
    'assignee',
    next(),
    choice.options.find((p) => p.name === 'Alex')!.key,
    item.version,
  );
  d.sync();
  d.expectClean();
  expect(new Chores(db).view().chores[0].assigneeIds).toEqual([1, alex]);
});

function movingTasks() {
  const db = fresh(),
    planning = new Planning(db),
    partner = createProfile('Sam', db);
  const ids = Array.from('ABCDE', (title) => {
    const id = createTask({ title }, db);
    planning.assign(id, null);
    return id;
  });
  return { db, planning, partner, ids, x: device(db), y: device(db) };
}

test.each([true, false])(
  'competing Queue and Focus moves need review in either order, Focus first %s',
  (focusFirst) => {
    const {
      db,
      ids: [, b],
      x,
      y,
    } = movingTasks();
    x.save('now', 'move', { id: b, section: 'focus', position: 0 });
    y.save('now', 'move', { id: b, section: 'also', position: 3 });
    const [first, second] = focusFirst ? [x, y] : [y, x];
    first.sync();
    first.expectClean();
    second.sync();
    const [item] = review(second.state);
    expect(item?.canRetry).toBe(true);
    expect(item.server).toContain(focusFirst ? 'Focus' : 'Queue');
    expect(second.view('now').tasks.find((t: Row) => t.id === b).section).toBe(focusFirst ? 'focus' : 'also');
    resolvePending(second.state, item.id, 'mine', next(), undefined, item.version);
    second.sync();
    second.expectClean();
    expect(getNow(undefined, db)[focusFirst ? 3 : 0].id).toBe(b);
  },
);

test('a full Focus blocks retry only until space is available', () => {
  const {
    planning,
    ids: [a, b, c, d],
    x,
    y,
  } = movingTasks();
  x.save('now', 'move', { id: b, section: 'focus', position: 0 });
  for (const id of [a, c, d]) y.save('now', 'move', { id, section: 'focus', position: 0 });
  y.sync();
  y.expectClean();
  x.sync();
  x.restart();
  const [item] = review(x.state);
  expect(item.canRetry).toBe(false);
  expect(item.problem).toMatch(/focus.*full/i);
  expect(() => resolvePending(x.state, item.id, 'mine', next(), undefined, item.version)).toThrow(/focus/i);
  planning.moveNow(1, d, 'also', 0);
  x.sync();
  const [ready] = review(x.state);
  expect(ready.canRetry).toBe(true);
  expect(() => resolvePending(x.state, item.id, 'mine', next(), undefined, item.version)).toThrow();
  resolvePending(x.state, ready.id, 'mine', next(), undefined, ready.version);
  x.sync();
  x.expectClean();
  expect(
    planning
      .view(1)
      .now.filter((t) => t.section === 'focus')
      .map((t) => t.taskId),
  ).toEqual([b, c, a]);
});

test('a deleted destination prevents retrying an impossible move', () => {
  const {
    db,
    ids: [a, b],
    x,
  } = movingTasks();
  x.save('now', 'move', { id: b, section: 'also', position: 0 });
  deleteTask(a, db);
  x.sync();
  const [item] = review(x.state);
  expect(item.canRetry).toBe(false);
  expect(item.problem).toMatch(/destination/i);
  expect(item.local).not.toMatch(/[0-9a-f]{32}/);
  resolvePending(x.state, item.id, 'server', next());
  x.expectClean();
});

test('a move cannot retry while its Task is hidden for the current day', () => {
  const {
    db,
    planning,
    ids: [a],
    x,
  } = movingTasks();
  x.setDay(shiftDate(today(db), -1));
  planning.assign(a, null, shiftDate(today(db), -1));
  x.sync();
  x.save('now', 'move', { id: a, section: 'focus', position: 0 });
  planning.hide(1, a);
  x.setDay(today(db));
  x.sync();
  const [item] = review(x.state);
  expect(item.canRetry).toBe(false);
  expect(item.problem).toMatch(/no longer queued/i);
  expect(() => resolvePending(x.state, item.id, 'mine', next(), undefined, item.version)).toThrow(
    /no longer queued/i,
  );
});

test('moves of adjacent tasks and moves by another Profile stay independent', () => {
  const {
    planning,
    partner,
    ids: [a, b],
    x,
    y,
  } = movingTasks();
  x.save('now', 'move', { id: b, section: 'focus', position: 0 });
  x.save('now', 'move', { id: b, section: 'also', position: 1 });
  y.save('now', 'move', { id: a, section: 'focus', position: 0 });
  y.save('now', 'move', { id: b, section: 'focus', position: 0 }, {}, partner);
  y.sync();
  y.expectClean();
  x.sync();
  x.expectClean();
  expect(planning.view(1).now[0].taskId).toBe(a);
  expect(planning.view(partner).now[0].taskId).toBe(b);
});

test.each([1, 'everyone'])(
  "yesterday's Calendar assignment to %s preserves today's Unqueue",
  (assigneeId) => {
    const db = fresh(),
      partner = createProfile('Sam', db),
      planning = new Planning(db),
      day = today(db),
      prior = shiftDate(day, -1);
    const id = createTask({ title: 'Ship' }, db);
    planning.assign(id, 1, prior);
    const d = device(db);
    d.setDay(prior);
    d.save('calendar', 'schedule', { taskId: id, assigneeId, startDate: prior });
    planning.hide(1, id, day);
    d.setDay(day);
    // Receive the dismissal while the local assignment still awaits upload.
    const page = pull(db, { since: d.state.cursor }, d.state.identity);
    if ('error' in page) throw Error(page.error);
    publish(d.state, { page: { ...page, capabilities }, records: page.records });
    expect(d.view('now').tasks).toHaveLength(0);
    d.sync();
    d.expectClean();
    expect(getNow(day, db, 1)).toHaveLength(0);
    expect(getNow(day, db, partner)).toHaveLength(assigneeId === 'everyone' ? 1 : 0);
    expect(getNow(shiftDate(day, 1), db, 1)).toHaveLength(1);
    // Explicit assignment today restores today, even when the start is earlier.
    d.save('calendar', 'schedule', { taskId: id, assigneeId, startDate: prior });
    expect(d.view('now').tasks).toHaveLength(1);
    d.sync();
    d.expectClean();
    expect(getNow(day, db, 1)).toHaveLength(1);
  },
);

test.each(['delete', 'rename and delete', 'rename and complete'])(
  'a reopened Project requires a fresh decision for %s',
  (mode) => {
    const db = fresh(),
      id = createProject('Work', db),
      task = createTask({ title: 'Pack', projectId: id }, db),
      d = device(db);
    const reopen = () => {
      setProjectCompleted(id, true, db);
      setProjectCompleted(id, false, db);
    };
    if (mode !== 'delete') d.save('project', 'rename', { name: 'Local', baseName: 'Work' }, { id });
    d.save('project', mode.endsWith('complete') ? 'complete' : 'delete', { completed: true }, { id });
    reopen();
    d.sync();
    d.restart();
    expect(getProject(id, db)?.state).toBe('active');
    expect(d.view('project', { id }).tasks.map((t: Row) => t.id)).toEqual([task]);
    const [old] = review(d.state);
    reopen();
    d.sync();
    expect(() => resolvePending(d.state, old.id, 'mine', next(), undefined, old.version)).toThrow(
      /changed again/,
    );
    const [again] = review(d.state);
    resolvePending(d.state, again.id, 'mine', next(), undefined, again.version);
    reopen();
    d.sync();
    expect(getProject(id, db)?.state).toBe('active');
    expect(getTask(task, db)?.project_ids).toEqual([id]);
    const [latest] = review(d.state);
    resolvePending(d.state, latest.id, 'mine', next(), undefined, latest.version);
    d.sync();
    d.expectClean();
    expect(getProject(id, db)?.state).toBe(mode.endsWith('complete') ? 'archived' : undefined);
    expect(getTask(task, db)).toBeDefined();
  },
);

test('Project deletion review also expires when membership changes', () => {
  const db = fresh(),
    id = createProject('Work', db),
    d = device(db);
  d.save('projects', 'delete', { id });
  createTask({ title: 'First', projectId: id }, db);
  d.sync();
  const [item] = review(d.state);
  createTask({ title: 'Second', projectId: id }, db);
  d.sync();
  expect(() => resolvePending(d.state, item.id, 'mine', next(), undefined, item.version)).toThrow();
});

test('local rename then delete still works after a previous Project reopening', () => {
  const db = fresh(),
    id = createProject('Work', db);
  setProjectCompleted(id, true, db);
  setProjectCompleted(id, false, db);
  const d = device(db);
  d.save('project', 'rename', { name: 'Local', baseName: 'Work' }, { id });
  d.save('project', 'delete', {}, { id });
  d.sync();
  d.expectClean();
  expect(getProject(id, db)).toBeUndefined();
});

test.each([true, false])('Queue up keeps the confirmed owner until eligible, Sam first %s', (samFirst) => {
  const db = fresh(),
    sam = createProfile('Sam', db),
    id = createTask({ title: 'Ship' }, db);
  const [first, second] = samFirst ? [sam, 1] : [1, sam];
  const x = device(db),
    y = device(db);
  for (const [d, person] of [
    [x, first],
    [y, second],
  ] as const)
    d.save('backlog', 'plan', { taskId: id, planned: true }, {}, person);
  x.sync();
  x.expectClean();
  y.sync();
  y.restart();
  expect(y.view('now', {}, second).tasks).toHaveLength(0);
  expect(y.view('backlog', {}, second).tasks[0]).toMatchObject({
    assignee_id: first,
    otherQueueOwner: samFirst ? 'Sam' : 'Default',
  });
  const [blocked] = review(y.state);
  expect(blocked.canRetry).toBe(false);
  expect(() => resolvePending(y.state, blocked.id, 'mine', next(), undefined, blocked.version)).toThrow(
    /queue/i,
  );
  new Planning(db).hide(first, id);
  y.sync();
  const [ready] = review(y.state);
  expect(ready).toMatchObject({ canRetry: true, local: 'Queue up for Everyone' });
  expect(() => resolvePending(y.state, blocked.id, 'mine', next(), undefined, blocked.version)).toThrow();
  resolvePending(y.state, ready.id, 'mine', next(), undefined, ready.version);
  y.sync();
  y.expectClean();
  expect(getNow(undefined, db, second)).toMatchObject([{ id, assignee_id: null }]);
  expect(getNow(undefined, db, first)).toHaveLength(0);
});

test('discarding edits to a deleted Task never offers an impossible Queue up retry', () => {
  const db = fresh(),
    id = createTask({ title: 'Ship' }, db),
    d = device(db);
  d.save('backlog', 'edit', { id, title: 'Pack' });
  d.save('backlog', 'plan', { taskId: id, planned: true });
  deleteTask(id, db);
  d.sync();
  const [copy] = review(d.state);
  resolvePending(d.state, copy.id, 'server', next(), undefined, copy.version);
  d.sync();
  const [item] = review(d.state);
  expect(item.canRetry).toBe(false);
  expect(item.problem).toMatch(/unavailable|deleted/i);
  resolvePending(d.state, item.id, 'server', next(), undefined, item.version);
  d.expectClean();
});

test('completed Projects keep existing labels but require reopening for new Tasks or labels', () => {
  const db = fresh(),
    id = createProject('Past', db),
    existing = createTask({ title: 'Prior', projectId: id }, db),
    newTask = createTask({ title: 'Fresh' }, db);
  setProjectCompleted(id, true, db);
  const d = device(db);
  const add = () => d.save('project', 'create', { title: 'Draft' }, { id });
  const link = () => d.save('backlog', 'addProject', { taskId: newTask, projectId: id });
  expect(add).toThrow(/reopen/i);
  expect(link).toThrow(/reopen/i);
  d.expectClean();
  expect(() =>
    executeTask('createInProject', { title: 'Direct' }, { profileId: 1, projectId: id }, db),
  ).toThrow(/reopen/i);
  expect(() => addTaskProject(newTask, id, db)).toThrow(/reopen/i);
  expect(() => updateTask(newTask, { title: 'Changed', projectIds: [id] }, db)).toThrow(/reopen/i);
  expect(getTask(newTask, db)?.title).toBe('Fresh');
  expect(getBacklog({}, db)).toHaveLength(2);
  updateTask(existing, { title: 'Kept', projectIds: [id] }, db);
  d.sync();
  expect(d.view('project', { id }).tasks.map((t: Row) => t.title)).toEqual(['Kept']);
  d.save('backlog', 'removeProject', { taskId: existing, projectId: id });
  d.save('project', 'complete', { completed: false }, { id });
  add();
  link();
  d.sync();
  d.expectClean();
  expect(
    d
      .view('project', { id })
      .tasks.map((t: Row) => t.title)
      .sort(),
  ).toEqual(['Draft', 'Fresh']);
});

test('an offline label waits for reopening if another device completed its Project', () => {
  const db = fresh(),
    id = createProject('Past', db),
    task = createTask({ title: 'Ship' }, db),
    d = device(db);
  d.save('backlog', 'addProject', { taskId: task, projectId: id });
  setProjectCompleted(id, true, db);
  d.sync();
  d.restart();
  const [blocked] = review(d.state);
  expect(blocked.canRetry).toBe(false);
  expect(blocked.problem).toMatch(/reopen/i);
  expect(d.view('project', { id }).tasks).toHaveLength(0);
  expect(() => resolvePending(d.state, blocked.id, 'mine', next(), undefined, blocked.version)).toThrow(
    /reopen/i,
  );
  setProjectCompleted(id, false, db);
  d.sync();
  const [ready] = review(d.state);
  expect(ready.canRetry).toBe(true);
  resolvePending(d.state, ready.id, 'mine', next(), undefined, ready.version);
  d.sync();
  d.expectClean();
  expect(getTask(task, db)?.project_ids).toEqual([id]);
});

test.each(['date', 'assignee', 'remove'])(
  'Schedule form protects a newer change before Save · %s',
  (mode) => {
    const db = fresh(),
      sam = createProfile('Sam', db),
      id = createTask({ title: 'Bring tea' }, db),
      day = today(db),
      later = shiftDate(day, 1);
    const plan = new Planning(db);
    plan.assign(id, 1, day);
    const d = device(db);
    const fields = {
      taskId: String(id),
      scheduleBase: day + '/1',
      startDate: mode === 'date' ? later : day,
      assigneeId: mode === 'date' ? '1' : String(sam),
    };
    const action = mode === 'remove' ? 'unschedule' : 'schedule';
    plan.assign(id, mode === 'date' ? sam : 1, mode === 'date' ? day : later);
    d.sync();
    expect(() => d.save('calendar', action, fields)).toThrow(/schedule changed/i);
    expect(() => executeTask(action, fields, { profileId: 1 }, db)).toThrow(/schedule changed/i);
    d.expectClean();
    expect(getTask(id, db)).toMatchObject({
      start_date: mode === 'date' ? day : later,
      assignee_id: mode === 'date' ? sam : 1,
    });
    d.save('calendar', action, { ...fields, scheduleBase: (mode === 'date' ? day + '/' + sam : later + '/1') + '/2' });
    d.sync();
    d.expectClean();
    expect(getTask(id, db)?.start_date).toBe(mode === 'remove' ? null : fields.startDate);
  },
);
test('a changed Schedule after Save stays visible until review', () => {
  const db = fresh(),
    id = createTask({ title: 'Ship' }, db),
    d = device(db);
  d.save('calendar', 'schedule', { taskId: id, scheduleBase: '/', startDate: today(db), assigneeId: 1 });
  new Planning(db).assign(id, null);
  d.sync();
  d.restart();
  expect(review(d.state)[0].problem).toBeTruthy();
  expect(d.view('now').tasks[0].assignee_id).toBeNull();
});
test.each(['cycle', 'deleted'])('rejected prerequisite replacement keeps the original · %s', (mode) => {
  const db = fresh(),
    projectId = createProject('Post', db);
  const [a, b, c] = ['Ship', 'Pack', 'Drive'].map((title) => createTask({ title, projectId }, db));
  addDependency(a, b, db);
  const d = device(db);
  d.save('backlog', 'dependency', { taskId: a, previousPrerequisiteId: b, prerequisiteId: c });
  if (mode === 'cycle') addDependency(c, a, db);
  else deleteTask(c, db);
  d.sync();
  d.restart();
  expect(d.view('backlog').taskMeta[a].prerequisites).toMatchObject([{ title: 'Pack' }]);
  expect(d.view('backlog', { state: 'blocked' }).tasks.map((t: Row) => t.id)).toContain(a);
  expect(d.view('projects').projects[0].next_task).toBe('Pack');
  const [conflict] = review(d.state);
  expect(conflict.canRetry).toBe(false);
  expect(() => resolvePending(d.state, conflict.id, 'mine', next(), undefined, conflict.version)).toThrow();
  if (mode === 'cycle') {
    removeDependency(c, a, db);
    d.sync();
    const [ready] = review(d.state);
    expect(ready.canRetry).toBe(true);
    expect(() => resolvePending(d.state, conflict.id, 'mine', next(), undefined, conflict.version)).toThrow();
    resolvePending(d.state, ready.id, 'mine', next(), undefined, ready.version);
    d.sync();
    d.expectClean();
    expect(d.view('backlog').taskMeta[a].prerequisites).toMatchObject([{ title: 'Drive' }]);
  }
});
test.each(['project', 'backlog'])('an unavailable destination disables retry · %s', (view) => {
  const db = fresh(),
    id = createProject('Picnic', db),
    [a, , c] = ['Tea', 'Milk', 'Coffee'].map((title) => createTask({ title, projectId: id }, db));
  const d = device(db);
  d.save(
    view,
    'move',
    { taskId: a, anchorId: c, edge: view === 'project' ? 'after' : 'before', group: 'unqueued' },
    { id },
  );
  deleteTask(c, db);
  d.sync();
  d.restart();
  const [item] = review(d.state);
  expect(item.canRetry).toBe(false);
  expect(item.problem).toMatch(/destination/i);
  expect(item.local).not.toMatch(/[0-9a-f]{32}/);
  expect(() => resolvePending(d.state, item.id, 'mine', next(), undefined, item.version)).toThrow(
    /destination/i,
  );
  resolvePending(d.state, item.id, 'server', next());
  d.expectClean();
});
test('an undo cannot displace a newer Chore turn', () => {
  const db = fresh(),
    { day, chores } = rotatingChore(db),
    d = device(db);
  checkDishes(d);
  d.sync();
  checkDishes(d, false);
  const later = shiftDate(day, 2);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(later + 'T12:00:00'));
  device(db);
  d.setDay(later);
  d.sync();
  d.restart();
  const [item] = review(d.state);
  expect(item.canRetry).toBe(false);
  expect(() => resolvePending(d.state, item.id, 'mine', next(), undefined, item.version)).toThrow(
    /newer occurrence/i,
  );
  expect(chores.due(null, later)).toMatchObject([{ assignee_id: 2, occurrence_count: 2 }]);
});
test.each(['pause', 'daily', 'weekly'])('reading ahead cannot change offline recurrence · %s', (mode) => {
  const run = (readAhead: boolean) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-10T12:00:00'));
    const db = fresh(),
      day = today(db),
      chores = new Chores(db),
      rule = {
        frequency: 'daily',
        interval: mode === 'daily' ? 7 : 1,
        startDate: day,
        weekdays: [],
        monthDays: [],
        months: [],
      };
    const id = chores.create({ title: 'Dishes', assigneeIds: [1], rule }, day),
      d = device(db);
    if (mode === 'pause') d.save('chores', 'active', { id, active: false, revision: 0 });
    else
      d.save('chores', 'edit', {
        id,
        title: 'Dishes',
        revision: 0,
        rule: JSON.stringify({ ...rule, interval: mode === 'daily' ? 1 : 7 }),
        assigneeIds: '[1]',
      });
    const later = shiftDate(day, 2);
    vi.setSystemTime(new Date(later + 'T12:00:00'));
    d.setDay(later);
    if (readAhead) device(db);
    d.sync();
    d.restart();
    d.expectClean();
    const expected = mode === 'daily' ? 3 : 1;
    expect(chores.due(null, later)).toMatchObject([{ occurrence_count: expected }]);
    expect(d.view('chores').dueChores[0].occurrence_count).toBe(expected);
    vi.useRealTimers();
  };
  run(false);
  run(true);
});
test.each(['check', 'reassign'])('offline pause preserves a peer action · %s', (mode) => {
  const db = fresh(),
    { day, id, chores } = rotatingChore(db),
    d = device(db);
  d.save('chores', 'active', { id, active: false, revision: 0 });
  const later = shiftDate(day, 2);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(later + 'T12:00:00'));
  const [o] = chores.due(null, later);
  if (mode === 'check') chores.complete(o.id, o.revision, true, 1, later);
  else chores.assign(o.id, o.revision, 2, 1, later);
  d.setDay(later);
  d.sync();
  d.restart();
  const [item] = review(d.state);
  expect(item.problem).toBeTruthy();
  expect(chores.view(later).chores[0].active).toBe(true);
  resolvePending(d.state, item.id, 'mine', next(), undefined, item.version);
  d.sync();
  d.expectClean();
  expect(chores.view(later).chores[0].active).toBe(false);
  if (mode === 'check') expect(chores.view(later).completedChores).toMatchObject([{ occurrence_count: 3 }]);
  else expect(chores.due(null, later)).toMatchObject([{ assignee_id: 2, occurrence_count: 3 }]);
});

test.each(['reuse', 'server'])(
  'duplicate Project recovers Task labels and drafts across uploads · %s',
  (choice) => {
    const db = fresh(),
      taskId = createTask({ title: 'Existing' }, db),
      d = device(db);
    d.save('backlog', 'createProjectTag', { taskId, projectName: 'Work' });
    const project = d.view('projects').projects[0];
    d.save('project', 'create', { title: 'Draft' }, { id: project.id });
    const task = d.view('project', { id: project.id }).tasks.find((t: Row) => t.title === 'Draft');
    d.save('backlog', 'plan', { taskId: task.id, planned: true });
    for (let i = 0; i < 55; i++) d.save('backlog', 'edit', { id: task.id, title: 'Draft ' + i });
    const target = createProject('WORK', db);
    d.sync();
    d.restart();
    const [issue] = review(d.state);
    expect(issue.collision?.name).toBe('WORK');
    expect(issue.collision?.reuse).toBeTruthy();
    expect(() => resolvePending(d.state, issue.id, 'reuse', next(), next(), issue.version)).toThrow();
    resolvePending(d.state, issue.id, choice, next(), issue.collision!.reuse, issue.version);
    const sent = outgoing(d.state)!;
    push(db, sent.identity, sent.deviceId, sent.commands);
    d.restart();
    d.sync();
    d.sync();
    d.expectClean();
    const labels = choice === 'reuse' ? [target] : [];
    expect(getTask(taskId, db)?.project_ids).toEqual(labels);
    expect(getNow(undefined, db)).toMatchObject([{ title: 'Draft 54', project_ids: labels }]);
    expect(d.view('projects').projects).toHaveLength(1);
  },
);
test.each(['delete', 'complete', 'rename', 'local delete'])(
  'Project reuse cannot target a changed or unsafe match · %s',
  (mode) => {
    const db = fresh(),
      taskId = createTask({ title: 'Ship' }, db),
      d = device(db);
    d.save('backlog', 'createProjectTag', { taskId, projectName: 'Work' });
    const local = d.view('projects').projects[0].id;
    const id = createProject('Work', db);
    d.sync();
    const [original] = review(d.state);
    expect(original.collision?.reuse).toBeTruthy();
    if (mode === 'delete') deleteProject(id, db);
    if (mode === 'complete') setProjectCompleted(id, true, db);
    if (mode === 'rename') renameProject(id, 'House', db);
    if (mode === 'local delete') d.save('projects', 'delete', { id: local });
    d.sync();
    const [latest] = review(d.state);
    expect(latest.collision?.reuse).toBeUndefined();
    expect(() =>
      resolvePending(d.state, original.id, 'reuse', next(), original.collision!.reuse, original.version),
    ).toThrow();
    expect(() =>
      resolvePending(d.state, latest.id, 'reuse', next(), original.collision!.reuse, latest.version),
    ).toThrow();
    resolvePending(d.state, latest.id, 'server', next(), undefined, latest.version);
    d.sync();
    d.expectClean();
    expect(getTask(taskId, db)?.project_ids).toEqual([]);
    if (mode !== 'delete') expect(getProject(id, db)).toBeTruthy();
  },
);

test.each(['none', 'label', 'queue', 'notes'])('Completion reviews a changed Task after %s', (prior) => {
  const db = fresh(),
    id = createTask({ title: 'Ship today' }, db),
    projectId = createProject('Logistics', db),
    d = device(db);
  if (prior === 'queue') d.save('backlog', 'plan', { taskId: id, planned: true });
  if (prior === 'notes') d.save('backlog', 'edit', { id, title: 'Ship today', details: 'Boxed' });
  if (prior === 'label') d.save('backlog', 'addProject', { taskId: id, projectId });
  d.save('backlog', 'state', { id, state: 'completed' });
  updateTask(id, { title: 'Hold shipment' }, db);
  d.sync();
  d.restart();
  expect(getTask(id, db)?.state).toBe('open');
  expect(d.view('backlog').tasks).toMatchObject([{ title: 'Hold shipment', state: 'open' }]);
  const [issue] = review(d.state);
  expect(issue.server).toContain('Hold shipment');
  resolvePending(d.state, issue.id, 'mine', next(), undefined, issue.version);
  d.sync();
  d.expectClean();
  expect(getTask(id, db)).toMatchObject({ title: 'Hold shipment', state: 'completed' });
  if (prior === 'notes') expect(getTask(id, db)?.details).toBe('Boxed');
});

test('Chore edits keep identity through first sync and save the reviewed title', () => {
  const db = fresh(),
    d = device(db);
  const fields = {
    title: 'Dishes',
    notes: '',
    assigneeIds: '[]',
    rule: JSON.stringify({
      startDate: today(db),
      frequency: 'daily',
      interval: 1,
      weekdays: [],
      monthDays: [],
      months: [],
    }),
  };
  d.save('chores', 'create', fields);
  const opened = d.view('chores').chores[0];
  d.sync();
  const peer = device(db),
    remote = peer.view('chores').chores[0];
  expect(remote.id).not.toBe(opened.id);
  const draft = { ...fields, id: opened.id, revision: opened.revision, choreKey: opened.key };
  expect(() => d.save('chores', 'edit', { ...draft, choreKey: next() })).toThrow();
  d.save('chores', 'edit', { ...draft, title: 'Local' });
  peer.save('chores', 'edit', { ...fields, id: remote.id, revision: remote.revision, title: 'Peer' });
  peer.sync();
  d.sync();
  d.restart();
  const [issue] = review(d.state);
  expect(issue.editable).toBe('Local');
  const originalPending = JSON.stringify(d.state.pending);
  for (const invalid of ['   ', 'X'.repeat(301)]) {
    expect(() => resolvePending(d.state, issue.id, 'mine', next(), invalid, issue.version)).toThrow(/chore/i);
    expect(JSON.stringify(d.state.pending)).toBe(originalPending);
  }
  resolvePending(d.state, issue.id, 'mine', next(), ' Agreed ', issue.version);
  d.restart();
  d.sync();
  d.expectClean();
  peer.sync();
  expect(peer.view('chores').chores).toMatchObject([{ key: opened.key, title: 'Agreed' }]);
  expect(() => d.save('chores', 'edit', draft)).toThrow(/changed/);
});

test('one confirmed Project name replaces the pending renames and releases linked Tasks', () => {
  const db = fresh(),
    d = device(db);
  d.save('projects', 'create', { name: 'Home' });
  const id = d.view('projects').projects[0].id;
  d.save('projects', 'rename', { id, name: 'House' });
  d.save('project', 'create', { title: 'Plumbing' }, { id });
  const taskId = d.view('project', { id }).tasks[0].id;
  d.save('backlog', 'plan', { taskId, planned: true });
  d.save('projects', 'rename', { id, name: 'Renovations' });
  const existing = createProject('Home', db);
  d.sync();
  d.restart();
  const [issue] = review(d.state);
  expect(issue.collision?.reuse).toBeUndefined();
  expect(issue.editable).toBe('Renovations');
  expect(() => resolvePending(d.state, issue.id, 'mine', next(), 'HOME', issue.version)).toThrow(/already/);
  resolvePending(d.state, issue.id, 'mine', next(), 'New House', issue.version);
  const sent = outgoing(d.state)!;
  push(db, sent.identity, sent.deviceId, sent.commands);
  d.restart();
  d.sync();
  d.expectClean();
  expect(getProject(existing, db)?.name).toBe('Home');
  expect(getNow(undefined, db)).toMatchObject([{ title: 'Plumbing', project_names: ['New House'] }]);
  expect(d.view('projects').projects).toHaveLength(2);
});

test('a rename of a deleted Project offers discard without an impossible retry', () => {
  const db = fresh(),
    id = createProject('Home', db),
    d = device(db);
  d.save('projects', 'rename', { id, name: 'House' });
  deleteProject(id, db);
  d.sync();
  const [issue] = review(d.state);
  expect(issue.canRetry).toBe(false);
  expect(issue.editable).toBeUndefined();
  expect(issue.problem).toMatch(/deleted/);
  expect(() => resolvePending(d.state, issue.id, 'mine', next(), 'House', issue.version)).toThrow();
  resolvePending(d.state, issue.id, 'server', next(), undefined, issue.version);
  d.expectClean();
});

test('discarding a missing author’s Project releases other authors’ Task edits', () => {
  const db = fresh(),
    sam = createProfile('Sam', db),
    id = createTask({ title: 'Pack' }, db),
    d = device(db);
  d.save('projects', 'create', { name: 'Work' }, {}, sam);
  d.save('backlog', 'addProject', { taskId: id, projectId: d.view('projects').projects[0].id });
  d.save('backlog', 'edit', { id, title: 'Packed' });
  deleteProfile(sam, 'Sam', db);
  d.sync();
  const [issue] = review(d.state);
  resolvePending(d.state, issue.id, 'server', next(), undefined, issue.version);
  d.sync();
  d.expectClean();
  expect(getTask(id, db)).toMatchObject({ title: 'Packed', project_ids: [] });
});

test.each(['backlog', 'project'])('a neighboring completion leaves a valid %s move intact', (view) => {
  const db = fresh(),
    id = createProject('Groceries', db);
  for (const title of ['Tea', 'Milk', 'Coffee', 'Eggs']) createTask({ title, projectId: id }, db);
  const d = device(db),
    [a, b, c, last] = d.view(view, { id }).tasks;
  d.save(view, 'move', { taskId: b.id, anchorId: last.id, edge: 'after', group: 'unqueued' }, { id });
  new Planning(db).setState(a.id, 'completed', 1);
  d.restart();
  d.sync();
  d.expectClean();
  const tasks = device(db).view(view, { id }).tasks;
  expect(tasks.filter((t: Row) => t.state === 'open').map((t: Row) => t.id)).toEqual([c.id, last.id, b.id]);
  if (view === 'project') expect(tasks[0]).toMatchObject({ id: a.id, state: 'completed' });
});

test.each(['backlog', 'project'])('a competing %s move still conflicts after moving back', (view) => {
  const db = fresh(),
    id = createProject('Groceries', db);
  for (const title of ['Tea', 'Milk', 'Coffee', 'Eggs']) createTask({ title, projectId: id }, db);
  const d = device(db),
    peer = device(db),
    [a, b, c, last] = d.view(view, { id }).tasks;
  const move = (writer: typeof d, anchor: Row, edge: string) => {
    const { moveVersion } = writer.view(view, { id }).tasks.find((t: Row) => t.id === b.id);
    writer.save(view, 'move', { taskId: b.id, anchorId: anchor.id, edge, group: 'unqueued', moveVersion }, { id });
  };
  move(d, last, 'after');
  move(peer, a, 'before');
  move(peer, c, 'before');
  peer.sync();
  peer.expectClean();
  d.sync();
  const [issue] = review(d.state);
  expect(issue.problem).toMatch(/position/);
  expect(issue.canRetry).toBe(true);
  resolvePending(d.state, issue.id, 'mine', next(), undefined, issue.version);
  d.sync();
  d.expectClean();
  expect(d.view(view, { id }).tasks.map((t: Row) => t.id)).toEqual([a.id, c.id, last.id, b.id]);
});

test('a Task move in a second Project is independent of its first Project', () => {
  const db = fresh(),
    id = createProject('Home', db),
    other = createProject('Office', db);
  const [first, middle, last] = ['Tea', 'Milk', 'Coffee'].map((title) =>
    createTask({ title, projectIds: [id, other] }, db),
  );
  const d = device(db),
    peer = device(db);
  d.save('project', 'move', { taskId: middle, anchorId: last, edge: 'after' }, { id });
  peer.save('project', 'move', { taskId: middle, anchorId: first, edge: 'before' }, { id: other });
  peer.sync();
  d.sync();
  d.expectClean();
  expect(d.view('project', { id }).tasks.map((t: Row) => t.id)).toEqual([first, last, middle]);
  expect(d.view('project', { id: other }).tasks.map((t: Row) => t.id)).toEqual([middle, first, last]);
});

test('recovered notes preserve indentation and trailing line endings',()=>{
  const db=fresh(),id=createTask({title:'Draft'},db),d=device(db);
  const details='    first\n    second\n';
  d.save('backlog','edit',{id,title:'Draft',details});
  deleteTask(id,db);
  d.sync();
  const r=review(d.state)[0];
  resolvePending(d.state,r.id,'copy',next(),r.editable,r.version,next);
  d.sync();
  d.expectClean();
  expect(getBacklog({},db)[0].details).toBe(details);
});

test('Task search matches Android examples across Backlog and Completed', () => {
  const db = fresh();
  const id = createTask({ title: 'paint', details: 'blue Été 99%' }, db);
  const d = device(db);
  for (const q of ['paint blue', 'paint ', 'ÉTÉ', '%', '_']) {
    const count = ['ÉTÉ', '%'].includes(q) ? 1 : 0;
    expect(d.view('backlog', { q }).tasks).toHaveLength(count);
    expect(getBacklog({ q }, db)).toHaveLength(count);
  }
  d.save('backlog', 'state', { id, state: 'completed' });
  expect(d.view('completed', { q: ' paint ' }).tasks).toHaveLength(1);
});

test('literal Backlog search and Calendar order agree with online reads',async()=>{
  const {getOrderedBacklog,getScheduledTasks}=await import('../../src/lib/server/repository');
  const db=fresh(),day=today(db),p=new Planning(db);
  for (const title of ['Z','Été','foo','a_b','99%','A','a']) p.schedule(createTask({title},db),{startDate:day,assigneeId:1});
  const d=device(db);
  for (const q of ['_', '%', 'été', 'foo ']){
    const local=d.view('backlog',{q}).tasks.map((t:Row)=>t.title);
    expect(local).toEqual(getOrderedBacklog({q},db).map(t=>t.title));
    expect(local).toHaveLength(q==='foo '?0:1);
  }
  expect(d.view('calendar').tasks.map((t:Row)=>t.id)).toEqual(getScheduledTasks(day,day,1,db).map(t=>t.id));
});
