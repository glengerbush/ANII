import { expect, test } from 'vitest';
import { outgoing, publish } from '$lib/offline/engine';
import { pull } from '$lib/server/sync/read';
import { capabilities, push } from '$lib/server/sync/write';
import { createTask, today, updateTask, getBacklog } from '$lib/server/repository';
import { save } from '$lib/offline/commands';
import { fresh, device, next } from './offline-device';

test.each(['tasks', 'projects', 'chores'])(
  'an overlapping pull sees uploaded %s exactly once before receipt',
  (kind) => {
    const db = fresh(),
      d = device(db);
    // Another tab has already started a pull when this tab saves and uploads.
    const since = d.state.cursor;
    if (kind === 'tasks') d.save('now', 'quickAdd', { title: 'Pack' });
    if (kind === 'projects') d.save('projects', 'create', { name: 'Travel' });
    if (kind === 'chores')
      d.save('chores', 'create', {
        title: 'Water',
        assigneeIds: '[1]',
        rule: JSON.stringify({
          startDate: today(db),
          frequency: 'daily',
          interval: 1,
          weekdays: [],
          months: [],
          monthDays: [],
        }),
      });
    const sent = outgoing(d.state)!;
    push(db, sent.identity, sent.deviceId, sent.commands);
    // Server receives the upload first but the reply is lost.
    const page = pull(db, { since }, sent.identity);
    if ('error' in page) throw Error(page.error);
    publish(d.state, { page: { ...page, capabilities }, records: page.records });
    d.restart();
    const view = kind === 'tasks' ? 'backlog' : kind;
    expect(d.state.pending).toHaveLength(1);
    expect(d.view(view)[kind]).toHaveLength(1);
    d.sync();
    d.expectClean();
    expect(d.view(view)[kind]).toHaveLength(1);
  },
);

// Real public IDs with distinct identities but the same temporary numeric ID.
const keys = ['3d4ed7780bd5599b52c67e5c432cb954', 'f0221d11a3a6a100f001566b415f9aa7'];
function createLocalProject(d: ReturnType<typeof device>, name: string, key: string) {
  save(d.state, {
    view: 'projects',
    action: 'create',
    fields: { name },
    query: {},
    day: d.view('now').date,
    profileId: 1,
    ids: [key, next(), next(), next()],
  });
}
test('a new offline Project avoids an existing temporary ID', () => {
  const db = fresh(),
    d = device(db);
  createLocalProject(d, 'First', keys[0]);
  createLocalProject(d, 'Second', keys[1]);
  const [first, second] = d.view('projects').projects;
  expect(first.id).not.toBe(second.id);
  d.save('project', 'create', { title: 'Belongs to second' }, { id: second.id });
  d.sync();
  d.expectClean();
  expect(d.view('backlog').tasks[0].project_names).toEqual(['Second']);
});

test('a stale temporary Project URL never routes to a peer’s colliding Project', () => {
  const db = fresh(),
    d = device(db),
    peer = device(db);
  createLocalProject(d, 'Mine', keys[0]);
  const id = d.view('projects').projects[0].id;
  createLocalProject(peer, 'Peer', keys[1]);
  peer.sync();
  d.sync();
  d.expectClean();
  expect(() => d.save('project', 'create', { title: 'Mine' }, { id })).toThrow(/available/);
  d.expectClean();
});

test('later pending edits and a peer’s notes both survive the overlapping pull', () => {
  const db = fresh(),
    d = device(db);
  d.save('now', 'quickAdd', { title: 'Original' });
  const task = d.view('now').tasks[0];
  const sent = outgoing(d.state)!;
  push(db, sent.identity, sent.deviceId, sent.commands);
  d.save('backlog', 'edit', { id: task.id, title: 'Revised' });
  updateTask(getBacklog({}, db)[0].id, { details: 'Peer notes' }, db);
  const page = pull(db, { since: d.state.cursor }, sent.identity);
  if ('error' in page) throw Error(page.error);
  publish(d.state, { page: { ...page, capabilities }, records: page.records });
  d.restart();
  expect(d.view('now').tasks).toMatchObject([{ key: task.key, title: 'Revised', details: 'Peer notes' }]);
  d.sync();
  d.expectClean();
  expect(getBacklog({}, db)).toMatchObject([{ title: 'Revised', details: 'Peer notes' }]);
});

test('a Pending change between Schedule reviews is visible only to the later review', () => {
  const db = fresh();
  const first = createTask({title:'First'},db);
  const second = createTask({title:'Second'},db);
  const d = device(db);
  d.save('calendar','schedule',{taskId:first, assigneeId:'everyone'});
  d.save('backlog','plan',{taskId:second, planned:true});
  d.save('calendar','schedule',{taskId:second, assigneeId:'everyone'});
  const [a,queue,b] = d.state.pending;
  a.problem = b.problem = 'Needs review';
  const page = pull(db, { since: d.state.cursor }, d.state.identity);
  if ('error' in page) throw Error(page.error);
  publish(d.state, { page: { ...page, capabilities }, records: page.records });
  expect(a.current).toMatchObject({assignee:null, start:null});
  expect(b.current).toMatchObject({assignee:queue.command.actor, start:queue.command.day});
});
