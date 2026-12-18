import { expect, test } from 'vitest';
import { nowWarnings } from '$lib/domain/now-warnings';
import { addDependency, createTask, getNow, addToPlan, today, saveSettings } from '$lib/server/repository';
import { device, fresh } from './offline-device';

test('direct and offline Now agree on warning details and dismissal identity', () => {
  const db = fresh();
  const day = today(db);
  const prep = createTask({ title: 'Prep' }, db);
  const paint = createTask({ title: 'Paint', dueAt: '2000-01-01', duration: '1h' }, db);
  addDependency(paint, prep, db);
  addToPlan(paint, day, undefined, db, 1);
  saveSettings({ daily_capacity_minutes: '5' }, db);
  const tasks = getNow(day, db, 1);
  const current = nowWarnings(tasks, day, 5);
  expect(device(db).view('now')).toMatchObject(current);
  expect(current.warnings.map(w => w.kind)).toEqual(['blocked', 'overdue', 'capacity']);
  expect(current.warnings[2].message).toContain('(5m)');
  const key = current.warningKey;
  expect(nowWarnings([{ ...tasks[0], id: 1000000000 }], day, 5).warningKey).toBe(key);
  expect(nowWarnings([{ ...tasks[0], key: 'replacement' }], day, 5).warningKey).not.toBe(key);
  expect(nowWarnings(tasks, day, 6).warningKey).not.toBe(key);
});
