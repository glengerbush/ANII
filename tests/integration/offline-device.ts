import { afterEach, expect, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { createDatabase } from '../../src/lib/server/db';
import { today, type Sqlite } from '../../src/lib/server/repository';
import { pull, matches, status } from '../../src/lib/server/sync/read';
import { capabilities, push } from '../../src/lib/server/sync/write';
import { exchange } from '$lib/offline/exchange';
import { publish } from '../../src/lib/offline/engine';
import { save } from '../../src/lib/offline/commands';
import { snapshot } from '../../src/lib/offline/views';
import type { Replica, Row } from '../../src/lib/offline/plan';

export const next = () => randomBytes(16).toString('hex');
const open: Sqlite[] = [];
export function fresh() {
  const db = createDatabase(':memory:').sqlite;
  open.push(db);
  return db;
}
afterEach(() => {
  for (const db of open.splice(0)) db.close();
  vi.useRealTimers();
});
export function device(db: Sqlite) {
  let replica: Replica;
  let day = today(db);
  function sync() {
    const run = exchange(replica);
    let step = run.next();
    while (!step.done) {
      const req = step.value;
      if (req.type === 'verify') {
        const server = status(db);
        step = run.next(matches(server, req.identity) && server.cursor >= req.since
          ? { verified: true } : { error: 'bootstrap_required' });
      } else if (req.type === 'push') {
        step = run.next(push(db, req.identity, req.deviceId, req.commands));
      } else {
        step = run.next({ ...pull(db, { since: req.since, page: req.page }, req.identity), capabilities });
      }
    }
    if (!step.value) replica.quarantine = true;
    else replica = publish(replica, { ...step.value, profileId: 1, deviceId: next() });
  }
  sync();
  return {
    sync,
    get state() {
      return replica;
    },
    setDay(value: string) {
      day = value;
    },
    restart() {
      replica = JSON.parse(JSON.stringify(replica));
    },
    save(view: string, action: string, fields: Row, query: Row = {}, profileId = 1) {
      const input = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, String(v)]));
      save(replica, {
        view,
        action,
        query,
        profileId,
        fields: input,
        day,
        ids: Array.from({ length: 5 }, next),
      });
    },
    view(view: string, q: Row = {}, profile = 1) {
      return snapshot(replica, day, view, q, profile).data;
    },
    expectClean() {
      expect(replica.pending.map((p) => [p.command.action, p.problem])).toEqual([]);
    },
  };
}
