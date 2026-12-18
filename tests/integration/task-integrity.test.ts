import { expect, test } from 'vitest';
import { scheduleBase } from '$lib/domain/plan-identity';
import { device, fresh } from './offline-device';
import { createProject, createTask, getNow, getTask } from '../../src/lib/server/repository';
import { executeTask } from '../../src/lib/server/task-operations';

test.each(['direct', 'offline'])('%s title-only edits preserve other fields until explicitly cleared', mode => {
  const db = fresh();
  const id = createTask({ title: 'Paint', details: 'Blue', duration: '1h', dueAt: '2027-02-03',
    remainingEffortMinutes: 45, leadTimeDays: 2 }, db);
  const d = device(db);
  function edit(fields: Record<string, string>) {
    const input = { id: String(id), ...fields };
    if (mode === 'direct') executeTask('edit', input, { profileId: 1 }, db);
    else {
      d.save('backlog', 'edit', input);
      d.restart();
      d.sync();
      d.expectClean();
    }
  }
  edit({ title: 'Paint room' });
  expect(getTask(id, db)).toMatchObject({ title: 'Paint room', details: 'Blue', duration_bucket: '1h',
    due_at: '2027-02-03', remaining_effort_minutes: 45, lead_time_days: 2 });
  edit({ title: 'Paint room', details: '', duration: '', dueAt: '', remainingHours: '', leadTimeDays: '' });
  expect(getTask(id, db)).toMatchObject({ details: '', duration_bucket: null, due_at: null,
    remaining_effort_minutes: null, lead_time_days: 0 });
});

test('stale profile and day cannot write through the shared task adapter', () => {
  const db = fresh();
  const taskId = String(createTask({ title: 'Original' }, db));
  const actor = { profileId: 1 };
  expect(() => executeTask('edit', { id: taskId, title: 'Wrong user', actorKey: 'old' }, actor, db)).toThrow(/profile/i);
  for (const op of ['schedule', 'unschedule'] as const) {
    expect(() => executeTask(op, { taskId, assigneeId: '1', planDate: '2001-01-01' }, actor, db)).toThrow(/date changed/);
  }
  expect(getTask(Number(taskId), db)).toMatchObject({ title: 'Original', start_date: null });
});

test('changing sections cannot undo another device’s removal from Now', () => {
  const db = fresh();
  const id = String(createTask({ title: 'Hidden' }, db));
  const actor = { profileId: 1 };
  executeTask('plan', { taskId: id }, actor, db);
  executeTask('remove', { id }, actor, db);
  expect(() => executeTask('section', { id, section: 'focus' }, actor, db)).toThrow(/queue/i);
  expect(getNow(undefined, db, 1)).toEqual([]);
});

test.each(['direct', 'offline'])('%s moving from Focus appends to Queue without reassigning', mode => {
  const db = fresh();
  const ids = ['One', 'Two', 'Three'].map(title => {
    const id = createTask({ title }, db);
    executeTask('schedule', { taskId: String(id), assigneeId: 'everyone' }, { profileId: 1 }, db);
    return id;
  });
  const [first, ...rest] = getNow(undefined, db, 1).map(task => task.id);
  expect(rest).toHaveLength(ids.length - 1);
  const d = device(db);
  for (const section of ['focus', 'also']) {
    const fields = { id: String(first), section };
    if (mode === 'direct') executeTask('section', fields, { profileId: 1 }, db);
    else d.save('now', 'section', fields);
  }
  if (mode === 'offline') {
    d.sync();
    d.expectClean();
  }
  expect(getNow(undefined, db, 1).map(task => task.id)).toEqual([...rest, first]);
  expect(getTask(first, db)?.assignee_id).toBeNull();
});

test('malformed actions cannot reopen completed work or queue a Task on either save path', () => {
  const db = fresh();
  const id = String(createTask({ title: 'Done' }, db));
  const taskId = String(createTask({ title: 'Waiting' }, db));
  executeTask('state', { id, state: 'completed' }, { profileId: 1 }, db);
  const d = device(db);
  for (const fields of [{ id }, { id, state: 'done' }] as Record<string, string>[]) {
    expect(() => d.save('completed', 'state', fields)).toThrow(/state/);
    expect(() => executeTask('state', fields, {}, db)).toThrow(/state/);
  }
  const invalid = { taskId, planned: 'off' };
  expect(() => d.save('backlog', 'plan', invalid)).toThrow(/Now/);
  expect(() => executeTask('plan', invalid, {}, db)).toThrow(/Now/);
  expect(() => d.save('calendar', 'deleteTask', { id })).toThrow(/view/);
  expect(() => d.save('now', 'reorder', { id, direction: 'left' })).toThrow(/direction/);
  d.expectClean();
  d.sync();
  expect(getNow(undefined, db, 1)).toHaveLength(0);
  expect(getTask(Number(id), db)?.state).toBe('completed');
  expect(db.prepare('SELECT task_id FROM task_completions').pluck().all()).toEqual([Number(id)]);
});

test.each(['unschedule', 'schedule'])('a stale Calendar cannot assign completed work but can remove its Schedule via %s', action => {
  const db = fresh();
  const id = createTask({ title: 'Original' }, db);
  executeTask('schedule', { taskId: String(id), assigneeId: 'everyone' }, { profileId: 1 }, db);
  const d = device(db);
  const opened = d.view('calendar').searchTasks.find((task: { id: number }) => task.id === id);
  const observed = { taskId: id, taskKey: opened.key, scheduleBase: scheduleBase(opened) };
  d.save('backlog', 'state', { id, state: 'completed' });
  expect(() => d.save('calendar', 'schedule', { ...observed, assigneeId: '1' })).toThrow(/reopen/i);
  expect(d.state.pending).toHaveLength(1);
  d.save('calendar', action, { ...observed, assigneeId: 'none' });
  d.sync();
  d.expectClean();
  expect(getTask(id, db)).toMatchObject({ state: 'completed', start_date: null });
});

test.each(['direct', 'offline'])('%s Now rejects moves stale across Now and Backlog, and follows the observed neighbor', mode => {
  const db = fresh();
  const actor = { profileId: 1 };
  const [a, b, c, d] = ['A', 'B', 'C', 'D'].map(title => {
    const id = createTask({ title }, db);
    executeTask('plan', { taskId: String(id) }, actor, db);
    return String(id);
  });
  const client = device(db);
  const order = () => mode === 'direct' ? getNow(undefined, db) : client.view('now').tasks;
  const ids = () => order().map((t: {id:number}) => String(t.id));
  const move = (action: 'moveNow' | 'section' | 'reorder', fields: Record<string, string>) =>
    mode === 'direct' ? executeTask(action, fields, actor, db) :
      client.save('now', action === 'moveNow' ? 'move' : action, fields);

  expect(ids()).toEqual([a, b, c, d]);
  // B was dropped immediately after C. A disappears before submission.
  executeTask('state', {id:a, state:'completed'}, actor, db);
  client.sync();
  const first = {id:b, section:'also', position:'2', anchorId:c, edge:'after', moveVersion:'0'};
  move('moveNow', first);
  expect(ids()).toEqual([c,b,d]);
  expect(order()[1].moveVersion).toBe(1);
  expect(() => move('moveNow', first)).toThrow(/moved/);
  expect(() => move('section', {id:b, section:'focus', moveVersion:'0'})).toThrow(/moved/);
  expect(() => move('reorder', {id:b, direction:'up', moveVersion:'0'})).toThrow(/moved/);
  expect(() => move('moveNow', {...first, moveVersion:'1', anchorId:a})).toThrow(/destination|available/i);
  client.sync();
  client.expectClean();
  expect(getNow(undefined,db).map(t=>String(t.id))).toEqual([c,b,d]);

  const fields = {taskId:b, group:'queued', anchorId:d, edge:'after', moveVersion:'1', planDate:client.view('now').date};
  if(mode==='direct') executeTask('moveBacklog', fields, actor, db);
  else client.save('backlog','move',fields);
  expect(() => move('moveNow', {...first, moveVersion:'1'})).toThrow(/moved/);
  move('moveNow', {...first, moveVersion:'2'});
  client.sync();
  client.expectClean();
  expect(getNow(undefined,db).map(t=>String(t.id))).toEqual([c,b,d]);
});

test.each(['backlog', 'project'] as const)('%s moves apply the same version rules online and offline', view => {
  for (const direct of [true, false]) {
    const db = fresh();
    const projectId = createProject('List', db);
    for (const title of ['A','B','C']) createTask({title, projectIds:[projectId]}, db);
    const client = device(db);
    const query = view === 'project' ? {id:projectId} : {};
    const list = () => client.view(view, query).tasks.map((task:{id:number}) => task.id);
    const [a,b,c] = list();
    const move = (anchorId:number, edge:string, version?:number) => {
      const fields = { taskId:String(b), anchorId:String(anchorId), edge, group:'unqueued',
        planDate:client.view('now').date, ...(version === undefined ? {} : {moveVersion:String(version)}) };
      if (direct) executeTask(view === 'project' ? 'moveProject' : 'moveBacklog',fields,{profileId:1,projectId},db);
      else client.save(view,'move',fields,query);
    };
    move(c,'after');
    client.sync();
    expect(list()).toEqual([a,c,b]);
    expect(() => move(a,'before')).toThrow(/moved/);
    expect(() => move(a,'before',0)).toThrow(/moved/);
    client.expectClean();
    move(a,'before',1);
    client.restart();
    client.sync();
    client.expectClean();
    expect(list()).toEqual([b,a,c]);
  }
});
