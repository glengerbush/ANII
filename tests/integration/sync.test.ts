import { afterEach, expect, test, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createDatabase } from '../../src/lib/server/db';
import { migrateChores } from '../../src/lib/server/db/chores-migration';
import { Chores } from '../../src/lib/server/chores';
import { Planning } from '../../src/lib/server/planning';
import {
  acceptProposal,
  addDependency,
  createProfile,
  createProject,
  createTask,
  deleteProfile,
  deleteTask,
  exportData,
  getTask,
  importData,
  moveProjectTask,
  recordMessage,
  recordProposal,
  saveSettings,
  updateTask,
  type Sqlite,
} from '../../src/lib/server/repository';
import { pull, status, type Page } from '../../src/lib/server/sync/read';
import { push } from '../../src/lib/server/sync/write';
import { POST } from '../../src/routes/api/sync/+server';

const opened: Sqlite[] = [];
const dirs: string[] = [];
function open(path = ':memory:') {
  const db = createDatabase(path).sqlite;
  opened.push(db);
  return db;
}
function directory() {
  const dir = mkdtempSync(join(tmpdir(), 'anii-sync-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  vi.useRealTimers();
  for (const db of opened.splice(0)) if (db.open) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const id = () => randomBytes(16).toString('hex');
const day = '2026-01-15';
const device = id();
function page(db: Sqlite, since: number | null = null, limit = 250, next?: Page) {
  const data = pull(db, { since, limit, page: next }, status(db));
  if ('error' in data) throw new Error(data.error);
  return data;
}
function command(db: Sqlite, action: object) {
  const actor = page(db).records.find((r) => r.kind === 'profiles' && r.value?.id === 1)!.publicId;
  return { operationId: id(), sequence: 1, actor, day, action };
}

test('legacy CRLF edit receipts still distinguish an exact replay from another payload', () => {
  const db = open();
  const identity = status(db);
  createTask({ title: 'Task', details: 'Old\nnotes' }, db);
  const task = page(db).records.find((r) => r.kind === 'tasks')!;
  const action = {
    kind: 'editTask', publicId: task.publicId, baseRevision: task.revision,
    base: { details: 'Old\r\nnotes' }, changes: { details: 'New\r\nnotes' },
  };
  const cmd = command(db, action);
  const accepted = push(db, identity, device, [cmd]);
  expect(accepted).toMatchObject({results: [{ status: 'applied' }]});
  expect(push(db, identity, device, [cmd])).toEqual(accepted);
  const changed = { ...cmd, action: { ...action, changes: { details: 'New\nnotes' } } };
  expect(push(db, identity, device, [changed])).toMatchObject({ results: [{ reason: 'id_reused' }] });
});

test('migrates a populated pre-sync database once and preserves the original backup', () => {
  const dir = directory(),
    path = join(dir, 'life.db'),
    old = new Database(path);
  old.exec(readFileSync('drizzle/0000_initial.sql', 'utf8'));
  migrateChores(old);
  old.exec('ALTER TABLE tasks ADD COLUMN creator_id INTEGER REFERENCES profiles(id) ON DELETE SET NULL');
  const projectId = createProject('Existing project', old);
  const task = createTask({ title: 'Existing task', projectId }, old, 1);
  new Planning(old).queue(1, task);
  old.close();
  const db = open(path),
    before = page(db);
  expect(before.records.map((r) => r.kind).sort()).toEqual([
    'profiles',
    'projects',
    'task_placements',
    'task_projects',
    'task_schedules',
    'tasks',
  ]);
  expect(before.records.find((r) => r.kind === 'task_projects')?.value).toMatchObject({
    task_id: task,
    project_id: projectId,
  });
  db.close();
  expect(page(open(path))).toEqual(before);
  const files = readdirSync(join(dir, 'backups'));
  expect(files).toHaveLength(1);
  const backup = new Database(join(dir, 'backups', files[0]), { readonly: true });
  try {
    expect(getTask(task, backup)?.title).toBe('Existing task');
    expect(backup.prepare("SELECT 1 FROM sqlite_schema WHERE name='sync_meta'").get()).toBeUndefined();
  } finally {
    backup.close();
  }
});

test('bootstrap and pull never expose partial commits or skip concurrent changes', () => {
  const db = open(),
    start = status(db);
  const a = createTask({ title: 'First' }, db);
  createTask({ title: 'Second' }, db);
  const initial = page(db, null, 1);
  expect(initial.cursor).toBeNull();
  expect(initial.next).toBeTruthy();
  updateTask(a, { title: 'Changed between pages' }, db);
  expect(pull(db, { since: null, page: initial.next! }, start)).toEqual({ error: 'restart_pull' });
  const first = page(db, start.cursor, 2);
  const last = page(db, start.cursor, 2, first.next!);
  const combined = [...first.records, ...last.records];
  expect(combined.filter((r) => r.kind === 'tasks').map((r) => r.value?.title)).toEqual([
    'Second',
    'Changed between pages',
  ]);
  expect(combined.filter((r) => r.kind === 'task_placements')).toHaveLength(2);
  expect(last.next).toBeNull();
  expect(page(db, last.cursor).records).toEqual([]);
  expect(() =>
    db.transaction(() => {
      deleteTask(a, db);
      throw Error('rollback');
    })(),
  ).toThrow('rollback');
  expect(page(db, last.cursor).records).toEqual([]);
  expect(getTask(a, db)).toBeTruthy();
});

test('online, AI, chore and cascade changes reach peers without leaking message or settings content', () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(day + 'T12:00:00Z'));
  const db = open();
  saveSettings({ timezone: 'America/New_York', current_priorities: 'private text' }, db);
  const msg = recordMessage('private text', db);
  const task = acceptProposal(recordProposal(msg, { title: 'Call', details: '' }, {}, db), db, 1);
  const pre = createTask({ title: 'Prepare' }, db);
  addDependency(task, pre, db, msg);
  const chores = new Chores(db);
  chores.create(
    {
      title: 'Dishes',
      rule: { startDate: day, frequency: 'daily', interval: 1, weekdays: [], monthDays: [], months: [] },
      assigneeIds: [1],
    },
    day,
  );
  const base = page(db);
  expect(base.timeZone).toBe('America/New_York');
  expect(JSON.stringify(base)).not.toMatch(/private text|source_message_id|ai_url|prompt_version/);
  const edge = base.records.find((r) => r.kind === 'dependencies')!;
  expect(edge.value).toMatchObject({ task_id: task, prerequisite_task_id: pre });
  deleteTask(pre, db);
  const [due] = chores.due(1, '2026-01-16');
  chores.complete(due.id, due.revision, true, 1, '2026-01-16');
  const delta = page(db, base.cursor).records;
  expect(delta.find((r) => r.publicId === edge.publicId)?.value).toBeNull();
  expect(delta.find((r) => r.kind === 'chore_occurrences')?.value).toMatchObject({
    occurrence_count: 2,
    completed_by: 1,
  });
  expect(page(db).records.some((r) => r.value === null)).toBe(false);
});

test('a lost response and restart create only one project, task, schedule and link', () => {
  const path = join(directory(), 'life.db');
  const db = open(path),
    identity = status(db);
  const action = {
    kind: 'createTask',
    publicId: id(),
    title: 'First',
    queue: true,
    project: { publicId: id(), name: 'Trip' },
  };
  const cmd = command(db, action);
  const saved = push(db, identity, device, [cmd]);
  expect(saved).toMatchObject({ results: [{ status: 'applied' }] });
  db.close();
  const reopened = open(path);
  expect(push(reopened, identity, device, [cmd])).toEqual(saved);
  expect(
    push(reopened, identity, device, [{ ...cmd, action: { ...action, title: 'Changed' } }]),
  ).toMatchObject({
    results: [{ reason: 'id_reused' }],
  });
  const delta = page(reopened, identity.cursor).records;
  expect(delta.map((r) => r.kind).sort()).toEqual([
    'projects',
    'task_placements',
    'task_projects',
    'task_schedules',
    'tasks',
  ]);
  expect(delta.find((r) => r.kind === 'tasks')).toMatchObject({
    publicId: action.publicId,
    value: { creator_id: 1, title: 'First' },
  });
  expect(delta.find((r) => r.kind === 'task_schedules')?.value).toMatchObject({
    start_date: day,
    assignee_id: 1,
  });
  expect(reopened.prepare("SELECT count(*) n FROM events WHERE event_type='created'").get()).toEqual({
    n: 2,
  });
});

test('a failed group rolls back its project and blocks only dependent commands', () => {
  const db = open(),
    identity = status(db);
  const first = command(db, { kind: 'createTask', publicId: id(), title: 'Task', queue: false });
  const collision = command(db, { ...first.action, project: { publicId: id(), name: 'Must roll back' } });
  const dependent = {
    ...command(db, { kind: 'createProject', publicId: id(), name: 'Wait' }),
    dependsOn: [collision.operationId],
  };
  const other = command(db, { kind: 'createProject', publicId: id(), name: 'Independent' });
  expect(push(db, identity, device, [first, collision, dependent, {}, other])).toMatchObject({
    results: [
      { status: 'applied' },
      { status: 'conflict', reason: 'id_taken' },
      { status: 'blocked' },
      { status: 'rejected' },
      { status: 'applied' },
    ],
  });
  expect(db.prepare('SELECT name FROM projects').all()).toEqual([{ name: 'Independent' }]);
});

test('merge independent task fields, report competing edits, recheck resolution and never resurrect deletion', () => {
  const db = open(),
    identity = status(db);
  const key = createTask({ title: 'Original', details: 'Notes' }, db);
  const base = page(db).records.find((r) => r.kind === 'tasks')!;
  const edit = { kind: 'editTask', publicId: base.publicId, baseRevision: base.revision };
  updateTask(key, { title: 'Server' }, db);
  const conflict = command(db, { ...edit, base: { title: 'Original' }, changes: { title: 'Local' } });
  const notes = command(db, { ...edit, base: { details: 'Notes' }, changes: { details: 'Updated notes' } });
  const outcome = push(db, identity, device, [conflict, notes]);
  expect(outcome).toMatchObject({
    results: [{ status: 'conflict', current: { value: { title: 'Server' } } }, { status: 'applied' }],
  });
  expect(getTask(key, db)).toMatchObject({ title: 'Server', details: 'Updated notes' });
  const attempt = command(db, {
    ...edit,
    baseRevision: status(db).cursor,
    base: { title: 'Server' },
    changes: { title: 'Local' },
  });
  updateTask(key, { title: 'Changed again' }, db);
  expect(push(db, identity, device, [attempt])).toMatchObject({
    results: [{ status: 'conflict', current: { value: { title: 'Changed again' } } }],
  });
  deleteTask(key, db);
  expect(push(db, identity, device, [{ ...attempt, operationId: id() }])).toMatchObject({
    results: [{ reason: 'missing_tasks' }],
  });
  expect(getTask(key, db)).toBeUndefined();
});

test('a deleted actor, different server or restored generation cannot silently redirect a write', () => {
  const db = open();
  createProfile('Another', db);
  const initial = status(db),
    snapshot = exportData(db);
  const cmd = command(db, { kind: 'createProject', name: 'Pending', publicId: id() });
  deleteProfile(1, 'Default', db);
  expect(push(db, initial, device, [cmd])).toMatchObject({ results: [{ reason: 'missing_profiles' }] });
  importData(snapshot, db);
  expect(status(db).serverId).toBe(initial.serverId);
  expect(status(db).generation).not.toBe(initial.generation);
  expect(push(db, initial, device, [cmd])).toEqual({ error: 'bootstrap_required' });
  expect(push(db, status(open()), device, [cmd])).toEqual({ error: 'bootstrap_required' });
  expect(pull(db, { since: initial.cursor }, initial)).toEqual({ error: 'bootstrap_required' });
  expect(db.prepare('SELECT name FROM projects').all()).toEqual([]);
});

test('HTTP transport rejects invalid versions and simple browser forms, and never caches a snapshot', async () => {
  const send = (body: unknown, client = 'sync-v1') =>
    POST({
      request: new Request('http://localhost/api/sync', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-anii-client': client },
        body: JSON.stringify(body),
      }),
    } as Parameters<typeof POST>[0]);
  const bootstrap = { version: 1, type: 'pull', since: null };
  expect((await send(bootstrap, '')).status).toBe(415);
  expect((await send({ ...bootstrap, version: 2 })).status).toBe(400);
  expect((await send({ ...bootstrap, since: 0 })).status).toBe(409);
  const result = await send(bootstrap);
  expect(result.headers.get('cache-control')).toBe('no-store');
  const { serverId, generation, records, cursor } = await result.json();
  const identity = { serverId, generation };
  const action = { kind: 'createProject', name: 'Kitchen', publicId: id() };
  const cmd = { operationId: id(), actor: records[0].publicId, day, action, sequence: 1 };
  const request = { type: 'push', version: 1, identity, deviceId: device, commands: [cmd] };
  const padding = 1_000_000 - Buffer.byteLength(JSON.stringify(request));
  const padded = {
    ...request,
    commands: [{ ...cmd, action: { ...action, name: action.name + ' '.repeat(padding) } }],
  };
  expect((await send({ ...padded, commands: Array(51).fill(cmd) })).status).toBe(400);
  expect((await send({ ...padded, extra: 'x' })).status).toBe(413);
  expect((await send(padded)).status).toBe(200);
  const applied = await (await send(request)).json();
  expect(applied.results[0].status).toBe('applied');
  expect(await (await send(request)).json()).toEqual(applied);
  expect(await (await send({ ...bootstrap, identity, since: cursor })).json()).toMatchObject({
    records: [{ publicId: action.publicId, value: { name: 'Kitchen' } }],
  });
});

test('two devices completing the same task record its original day once and a stale retry cannot undo reopening', () => {
  const db = open(),
    identity = status(db);
  const task = createTask({ title: 'Carry over' }, db);
  const planning = new Planning(db);
  planning.schedule(task, { assigneeId: 1, startDate: day });
  const { records } = page(db);
  const target = records.find((r) => r.kind === 'tasks')!;
  const cmd = command(db, {
    kind: 'completeTask',
    publicId: target.publicId,
    baseRevision: target.revision,
    scheduleRevision: records.find((r) => r.kind === 'task_schedules')!.revision,
  });
  const first = push(db, identity, device, [cmd]);
  expect(first).toMatchObject({ results: [{ status: 'applied' }] });
  expect(push(db, identity, id(), [{ ...cmd, operationId: id() }])).toMatchObject({
    results: [{ status: 'applied' }],
  });
  expect(db.prepare('SELECT day_date FROM task_completions').all()).toEqual([{ day_date: day }]);
  expect(db.prepare("SELECT count(*) n FROM events WHERE event_type='state_changed'").get()).toEqual({
    n: 1,
  });
  planning.setState(task, 'open', 1);
  expect(push(db, identity, device, [cmd])).toEqual(first);
  expect(push(db, identity, id(), [{ ...cmd, operationId: id() }])).toMatchObject({
    results: [{ reason: 'changed_task' }],
  });
  expect(getTask(task, db)?.state).toBe('open');
});

test('chore retries rotate once and an offline check never clears additional accrual', () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(day + 'T12:00:00'));
  const db = open(),
    identity = status(db),
    other = createProfile('Partner', db);
  const chores = new Chores(db);
  chores.create(
    {
      title: 'Dishes',
      rule: { startDate: day, frequency: 'daily', interval: 1, weekdays: [], monthDays: [], months: [] },
      assigneeIds: [1, other],
    },
    day,
  );
  function check() {
    const occurrence = page(db).records.find(
      (r) => r.kind === 'chore_occurrences' && !r.value?.completed_at,
    )!;
    return {
      ...command(db, {
        kind: 'completeChore',
        publicId: occurrence.publicId,
        baseRevision: occurrence.revision,
        ruleRevision: 0,
        lastDueDate: occurrence.value!.last_due_date,
      }),
      day: String(occurrence.value!.last_due_date),
    };
  }
  const cmd = check();
  const first = push(db, identity, device, [cmd]);
  expect(first).toMatchObject({ results: [{ status: 'applied' }] });
  expect(push(db, identity, device, [cmd])).toEqual(first);
  expect(push(db, identity, id(), [{ ...cmd, operationId: id() }])).toMatchObject({
    results: [{ status: 'applied' }],
  });
  vi.setSystemTime(new Date('2026-01-16T12:00:00'));
  expect(
    page(db).records.find((r) => r.kind === 'chore_occurrences' && !r.value?.completed_at)?.value
      ?.assignee_id,
  ).toBe(other);
  const missed = check();
  chores.due(null, '2026-01-17');
  expect(push(db, identity, device, [missed])).toMatchObject({
    results: [{ status: 'conflict', reason: 'changed_chore' }],
  });
  expect(chores.due(null, '2026-01-17')[0]).toMatchObject({ occurrence_count: 2, assignee_id: other });
  expect(db.prepare('SELECT next_assignee FROM chores').get()).toEqual({ next_assignee: 1 });
});

test('project rename races, duplicate names and independent queued work get separate outcomes', () => {
  const db = open(),
    identity = status(db);
  createProject('First', db);
  const project = page(db).records.find((r) => r.kind === 'projects')!;
  const rename = {
    kind: 'renameProject',
    publicId: project.publicId,
    baseRevision: project.revision,
    base: 'First',
    name: 'Second',
  };
  const first = command(db, rename);
  const second = command(db, { ...rename, name: 'Third' });
  const duplicate = command(db, { kind: 'createProject', publicId: id(), name: 'SECOND' });
  const task = {
    ...command(db, {
      kind: 'createTask',
      publicId: id(),
      title: 'Unrelated',
      queue: true,
      project: project.publicId,
    }),
    dependsOn: [first.operationId],
  };
  expect(push(db, identity, device, [task, first, second, duplicate, task])).toMatchObject({
    results: [
      { status: 'blocked' },
      { status: 'applied' },
      { reason: 'changed_name' },
      { reason: 'project_name_taken' },
      { status: 'applied' },
    ],
  });
  expect(db.prepare('SELECT name FROM projects').all()).toEqual([{ name: 'Second' }]);
  expect(db.prepare('SELECT project_id FROM task_projects').all()).toEqual([
    { project_id: project.value!.id },
  ]);
});

test('shared client fixture converges after retry over HTTP', async () => {
  const fixture = JSON.parse(readFileSync('tests/fixtures/sync-v1.json', 'utf8'));
  async function send(body: unknown) {
    const response = await POST({
      request: new Request('http://localhost/api/sync', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-anii-client': 'sync-v1' },
        body: JSON.stringify(body),
      }),
    } as Parameters<typeof POST>[0]);
    expect(response.status).toBe(200);
    return response.json();
  }
  const { serverId, generation, cursor, records } = await send(fixture.bootstrap);
  const identity = { serverId, generation };
  fixture.push.identity = identity;
  fixture.push.commands[0].actor = records.find((r: { kind: string }) => r.kind === 'profiles').publicId;
  const first = await send(fixture.push);
  expect(first.results[0].status).toBe('applied');
  expect(await send(fixture.push)).toEqual(first);
  const delta = await send({ ...fixture.bootstrap, identity, since: cursor });
  expect(delta.records.map((r: { kind: string }) => r.kind).sort()).toEqual(fixture.expectedChanges);
});

test.each([0, 300])('50 Project completions avoid full replica reads with %i unrelated Tasks', (size) => {
  const db = open();
  for (let i = 0; i < 50; i++) createProject('Project ' + i, db);
  const { records } = page(db);
  const actor = records.find((r) => r.kind === 'profiles' && r.value?.id === 1)!.publicId;
  const commands = records
    .filter((r) => r.kind === 'projects')
    .map((r, i) => ({
      operationId: id(),
      sequence: i + 1,
      actor,
      day,
      action: {
        kind: 'change',
        op: 'projectState',
        target: r.publicId,
        on: true,
        before: JSON.stringify({ state: 'active', stateVersion: 0 }),
        guard: r.revision,
      },
    }));
  for (let i = 0; i < size; i++) createTask({ title: 'Task ' + i }, db);
  new Planning(db).view(1);
  const identity = status(db);
  const reads = vi.spyOn(db, 'prepare');
  const result = push(db, identity, device, commands);
  if ('error' in result) throw Error(result.error);
  expect(result.results.filter((r) => r.status === 'applied')).toHaveLength(50);
  const unnecessary = reads.mock.calls.filter(
    ([sql]) => /\b(?:FROM|JOIN)\s+tasks\b/i.test(sql) || /FROM sync_records WHERE deleted=0/i.test(sql),
  );
  expect(unnecessary.length).toBe(0);
});

test('history-only pulls paginate without changing Task revisions or exposing private event data', () => {
  const db = open();
  const ids = ['A', 'B', 'C'].map((title) => createTask({ title }, db));
  const initial = page(db);
  const events = db.prepare("INSERT INTO events(entity_type,entity_id,event_type,data) VALUES('task',?,?,?)");
  for (let i = 0; i < 24; i++)
    for (const id of ids.slice(0, 2)) events.run(id, 'log' + i, '{"secret":"private event"}');
  const first = page(db, initial.cursor, 1);
  expect(first.next).toBeTruthy();
  const last = page(db, initial.cursor, 1, first.next!);
  expect(last.next).toBeNull();
  const changed = [...first.records, ...last.records];
  expect(changed.map((t) => t.value?.id)).toEqual(ids.slice(0, 2));
  for (const row of changed) {
    expect(row.revision).toBe(initial.records.find((t) => t.publicId === row.publicId)?.revision);
    expect(row.value?.history).toHaveLength(20);
    expect(row.value?.history).toMatchObject(
      Array.from({ length: 20 }, (_, i) => ({ event_type: 'log' + (23 - i) })),
    );
  }
  expect(JSON.stringify(changed)).not.toContain('private event');
  expect(page(db, last.cursor).records).toEqual([]);
  expect(() =>
    db.transaction(() => {
      events.run(ids[0], 'rollback', '{}');
      throw Error('rollback');
    })(),
  ).toThrow('rollback');
  expect(page(db, last.cursor).records).toEqual([]);
  deleteTask(ids[0], db);
  expect(page(db, last.cursor).records.filter((r) => r.kind === 'tasks')).toMatchObject([{ value: null }]);
});

test('upgrading existing sync data refreshes history once while preserving identity and edit guards', () => {
  const dir = directory(),
    path = join(dir, 'old-sync.db'),
    db = open(path);
  const task = createTask({ title: 'Task' }, db);
  const base = page(db),
    original = base.records.find((r) => r.kind === 'tasks')!;
  db.exec(`DROP TRIGGER sync_task_history;
   DROP INDEX task_history_recent;
   DROP INDEX sync_pull_order;
   ALTER TABLE sync_records DROP COLUMN pull_cursor;
   ALTER TABLE sync_records DROP COLUMN history_cursor;`);
  db.prepare("INSERT INTO events(entity_type,entity_id,event_type) VALUES('task',?,'missed')").run(task);
  db.close();
  const upgraded = open(path);
  const delta = page(upgraded, base.cursor);
  expect(delta.generation).toBe(base.generation);
  expect(delta.serverId).toBe(base.serverId);
  expect(delta.records).toMatchObject([
    {
      kind: 'tasks',
      revision: original.revision,
      publicId: original.publicId,
      value: { history: [{ event_type: 'missed' }, { event_type: 'created' }] },
    },
  ]);
  upgraded.close();
  const reopened = open(path);
  expect(page(reopened, delta.cursor).records).toEqual([]);
  expect(readdirSync(join(dir, 'backups'))).toHaveLength(1);
});

test('an existing Project move reaches old replicas once without changing membership identity', () => {
  const path = join(directory(), 'moves.db'),
    db = open(path),
    projectId = createProject('Project', db);
  const [a, b] = ['A', 'B'].map((title) => createTask({ title, projectId }, db));
  moveProjectTask(projectId, a, b, 'after', db);
  const first = page(db);
  const membership = first.records.find((r) => r.kind === 'task_projects' && r.value?.task_id === a)!;
  db.exec('DROP INDEX project_move_history');
  db.close();
  const upgraded = open(path);
  const delta = page(upgraded, first.cursor);
  expect(delta.records).toMatchObject([
    {
      publicId: membership.publicId,
      revision: membership.revision,
      value: { moveVersion: 1 },
    },
  ]);
  upgraded.close();
  expect(page(open(path), delta.cursor).records).toEqual([]);
});

test('large note retries retain the complete original result without duplicating note history',()=>{
  const db=open(), identity=status(db);
  const task=createTask({title:'Draft'},db);
  const original=page(db).records.find(r=>r.kind==='tasks')!;
  const notes='Large draft\n'.repeat(7500);
  const edit=command(db,{kind:'editTask',publicId:original.publicId,baseRevision:original.revision,
    base:{details:''},changes:{details:notes}});
  const first=push(db,identity,device,[edit]);
  expect(first).toMatchObject({results:[{status:'applied',records:[{value:{details:notes}}]}]});
  updateTask(task,{details:'Newer text'},db);
  expect(push(db,identity,device,[edit])).toEqual(first);
  expect(getTask(task,db)?.details).toBe('Newer text');
  expect(db.prepare('SELECT length(outcome) FROM sync_receipts WHERE operation_id=?').pluck().get(edit.operationId)).toBeLessThan(10000);
  expect(db.prepare("SELECT max(length(data)) FROM events WHERE event_type='updated' AND entity_type='task'").pluck().get()).toBeLessThan(1000);
});
