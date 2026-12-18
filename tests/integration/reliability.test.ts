import { scheduleBase } from '../../src/lib/domain/plan-identity';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { createDatabase } from '../../src/lib/server/db';
import { executeTask } from '../../src/lib/server/task-operations';
import {
  createProfile,
  createProject,
  getProjectTasks,
  createTask,
  getTask,
  getBacklog,
  getOrderedBacklog,
  today,
  addDependency,
  type Sqlite,
} from '../../src/lib/server/repository';
import { prerequisiteContext } from '../../src/lib/server/prerequisites';

let db: Sqlite;
beforeEach(() => {
  db = createDatabase(':memory:').sqlite;
});
afterEach(() => db.close());

test.each(['edit', 'schedule', 'state', 'plan', 'deleteTask'] as const)(
  'direct %s checks the identity of the actual target',
  (op) => {
    const id = createTask({ title: 'Example' }, db);
    const other = createTask({ title: 'Another' }, db);
    const tasks = getBacklog({}, db);
    const taskKey = tasks.find((t) => t.id === id)!.key;
    const wrongKey = tasks.find((t) => t.id === other)!.key;
    const key = ['schedule', 'plan'].includes(op) ? 'taskId' : 'id';
    const run = (provided: string) =>
      executeTask(
        op,
        {
          id: String(other),
          taskId: String(other),
          [key]: String(id),
          taskKey: provided,
          title: 'Edit',
          state: 'completed',
          planDate: today(db),
          assigneeId: '1',
        },
        { profileId: 1 },
        db,
      );
    expect(() => run(wrongKey)).toThrow(/task changed/i);
    expect(run(taskKey).success).toBe(true);
    expect(getTask(other, db)?.title).toBe('Another');
  },
);

test('direct Backlog moves reject stale decisions and accept a refreshed one', () => {
  const [a, b, c] = ['A', 'B', 'C'].map((title) => createTask({ title }, db));
  const version = () => getOrderedBacklog({}, db, 1).find((t) => t.id === b)!.moveVersion;
  const move = (anchor: number, edge: string, v?: number) =>
    executeTask(
      'moveBacklog',
      {
        taskId: String(b),
        anchorId: String(anchor),
        edge,
        group: 'unqueued',
        planDate: today(db),
        ...(v === undefined ? {} : { moveVersion: String(v) }),
      },
      { profileId: 1 },
      db,
    );
  const initial = version();
  move(a, 'after', initial);
  expect(version()).toBe(initial + 1);
  expect(() => move(c, 'before', initial)).toThrow(/moved/);
  expect(() => move(c, 'before')).toThrow(/moved/);
  expect(move(c, 'before', version()).success).toBe(true);
});

test('new titles respect the limit while legacy titles can be corrected', () => {
  const title = 'a'.repeat(1001);
  expect(() => executeTask('quickAdd', { title }, { profileId: 1 }, db)).toThrow(/1000/);
  const id = createTask({ title: 'Original' }, db);
  db.prepare('UPDATE tasks SET title=? WHERE id=?').run(title, id);
  executeTask(
    'edit',
    { id: String(id), title: 'Short', editBase: JSON.stringify({ title }) },
    { profileId: 1 },
    db,
  );
  expect(getTask(id, db)?.title).toBe('Short');
});

test('check plan deduplicates converging paths and caps large contexts', () => {
  const root = createTask({ title: 'Root' }, db);
  let layer = [root];
  for (let i = 0; i < 10; i++) {
    const next = ['A', 'B'].map((x) => createTask({ title: x + i }, db));
    for (const t of layer) for (const pre of next) addDependency(t, pre, db);
    layer = next;
  }
  expect(prerequisiteContext(db, [root]).prerequisiteChains).toHaveLength(20);
  db.prepare('UPDATE tasks SET title=?').run('x'.repeat(1000));
  const context = prerequisiteContext(db, [root, ...getBacklog({}, db).map((t) => t.id)]);
  expect(context.prerequisitesTruncated).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(context.prerequisiteChains))).toBeLessThanOrEqual(32_001);
});

test('Project moves share a version across profiles, independent of other Projects', () => {
  const work = createProject('Work', db),
    home = createProject('Home', db);
  const other = createProfile('Sam', db);
  const [id, anchor] = ['A', 'B'].map((title) => createTask({ title, projectIds: [work, home] }, db));
  const version = (project: number) => getProjectTasks(project, db).find((t) => t.id === id)!.moveVersion;
  const move = (projectId: number, profileId: number, moveVersion: number) =>
    executeTask(
      'moveProject',
      {
        taskId: String(id),
        anchorId: String(anchor),
        edge: 'after',
        moveVersion: String(moveVersion),
      },
      { projectId, profileId },
      db,
    );
  const initial = version(work);
  move(work, 1, initial);
  expect(version(work)).toBe(initial + 1);
  expect(() => move(work, other, initial)).toThrow(/moved/);
  expect(version(home)).toBe(initial);
  move(home, other, initial);
  move(work, other, version(work));
});

test('an identical Schedule write does not advance the version', () => {
  const id = createTask({ title: 'Example' }, db);
  const fields = { taskId: String(id), assigneeId: '1', startDate: today(db) };
  executeTask('schedule', fields, { profileId: 1 }, db);
  const before = getTask(id, db)!;
  executeTask('schedule', { ...fields, scheduleBase: scheduleBase(before) }, { profileId: 1 }, db);
  expect(getTask(id, db)?.scheduleVersion).toBe(before.scheduleVersion);
});
