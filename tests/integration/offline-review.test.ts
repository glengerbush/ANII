import { expect, test } from 'vitest';
import { resolvePending, review } from '../../src/lib/offline/commands';
import { createTask, today, updateTask } from '../../src/lib/server/repository';
import { outgoing, publish } from '../../src/lib/offline/engine';
import { pull } from '../../src/lib/server/sync/read';
import { capabilities, push } from '../../src/lib/server/sync/write';
import { device, fresh, next } from './offline-device';

test('a malformed acknowledgement keeps the whole upload retryable after restart', () => {
  const db = fresh();
  const d = device(db);
  for (const title of ['One', 'Two']) d.save('now', 'quickAdd', { title });
  const sent = outgoing(d.state)!;
  const ack = push(db, sent.identity, sent.deviceId, sent.commands);
  if ('error' in ack) throw Error(ack.error);
  const page = pull(db, { since: d.state.cursor }, d.state.identity);
  if ('error' in page) throw Error(page.error);
  const before = structuredClone(d.state);
  const packet = { page: { ...page, capabilities }, records: page.records, sent };
  for (const results of [
    [ack.results[0], { status: 'applied' }],
    [ack.results[0], { status: 'applied', operationId: '' }],
    [ack.results[0], ack.results[0]],
    [ack.results[0], { ...ack.results[1], status: 'unknown' }],
    [ack.results[0]],
    [...ack.results, ack.results[0]],
  ]) {
    expect(() => publish(d.state, { ...packet, results })).toThrow('Unconfirmed sync response');
    expect(d.state).toEqual(before);
  }
  d.restart();
  d.sync();
  d.expectClean();
  expect(d.view('backlog').tasks.map((t: { title: string }) => t.title).sort()).toEqual(['One', 'Two']);
});

test('a stale discard decision cannot remove newer links from a rejected project', () => {
  const db = fresh();
  const taskId = createTask({ title: 'Keep this link' }, db);
  const d = device(db);
  d.setDay('2099-01-01');
  d.save('projects', 'create', { name: 'Draft project' });
  d.sync();
  const [stale] = review(d.state);
  d.setDay(today(db));
  const projectId = d.view('projects').projects[0].id;
  d.save('backlog', 'addProject', { taskId, projectId });
  expect(() => resolvePending(d.state, stale.id, 'server', next(), undefined, stale.version)).toThrow(
    'Review the latest values',
  );
  const [latest] = review(d.state);
  resolvePending(d.state, latest.id, 'mine', next(), 'Draft project', latest.version);
  d.sync();
  d.expectClean();
  const id = d.view('projects').projects[0].id;
  expect(d.view('project', { id }).tasks).toMatchObject([{ id: taskId }]);
});

test('editing a conflicted title uses the same validation as the task editor', () => {
  const db = fresh();
  const id = createTask({ title: 'Task' }, db);
  const d = device(db);
  d.save('backlog', 'edit', { id, title: 'Local' });
  updateTask(id, { title: 'Peer' }, db);
  d.sync();
  const [item] = review(d.state);
  expect(() => resolvePending(d.state, item.id, 'mine', next(), 'A\0B', item.version)).toThrow(
    'Remove null characters',
  );
  expect(review(d.state)[0].editable).toBe('Local');
});

test('invalid project names never enter the outbox or replace a valid retry', () => {
  const db = fresh();
  const d = device(db);
  const create = (name: string) => d.save('projects', 'create', { name });
  expect(() => create('Draft\0')).toThrow('Remove null characters');
  d.expectClean();
  d.setDay('2099-01-01');
  create('Draft');
  d.sync();
  const [item] = review(d.state);
  expect(() => resolvePending(d.state, item.id, 'mine', next(), 'A\0B', item.version)).toThrow(
    'Remove null characters',
  );
  expect(review(d.state)[0].editable).toBe('Draft');
});
