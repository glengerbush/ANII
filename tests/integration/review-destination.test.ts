import { expect, test } from 'vitest';
import { device, fresh, next } from './offline-device';
import { resolvePending, review } from '$lib/offline/commands';
import { createProject, deleteProject, renameProject } from '$lib/server/repository';

test('a Task recovery cannot silently follow a replacement Project that changed names', () => {
  const db = fresh();
  const source = createProject('Old project', db);
  const other = createProject('Home', db);
  const d = device(db);
  d.save('project', 'create', { title: 'Paint' }, { id: source });
  deleteProject(source, db);
  d.sync();
  const [shown] = review(d.state);
  const home = shown.projectOptions![0];
  expect(home.name).toBe('Home');
  renameProject(other, 'Work', db);
  createProject('Home', db);
  d.sync();
  expect(() => resolvePending(d.state, shown.id, 'rehome', next(), home.key, shown.version)).toThrow(/review/i);
  const [changed] = review(d.state);
  const selected = changed.projectOptions!.find((p) => p.name === 'Home')!;
  expect(selected.key).not.toBe(home.key);
  resolvePending(d.state, changed.id, 'rehome', next(), selected.key, changed.version);
  d.sync();
  d.expectClean();
  expect(d.view('backlog').tasks).toMatchObject([{ title: 'Paint', project_names: ['Home'] }]);
});
