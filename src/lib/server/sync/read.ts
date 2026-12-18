import { placementMoves, recentTaskHistory } from '../task-reads';
import { replicated, projectCompletionDay, projectStateVersion, projectMoves, taskStateVersion, scheduleVersion, priorMoves, type Kind } from '../db/sync-migration';
import { Chores } from '../chores';
import { Planning } from '../planning';
import { listProfiles, today, type Sqlite } from '../repository';

export type Identity = { serverId: string; generation: string };
export type Page = { after: number; through: number };
export type Pull = { since: number | null; page?: Page; limit?: number };
export type Metadata = {
  kind: Kind;
  publicId: string;
  revision: number;
  deleted: number;
  source_key: string;
};
type Data = Record<string, string | number | null>;

export function status(db: Sqlite) {
  return db.prepare('SELECT server_id AS serverId,generation,cursor FROM sync_meta').get() as Identity & {
    cursor: number;
  };
}

export function matches(current: Identity, expected: Identity) {
  return current.serverId === expected.serverId && current.generation === expected.generation;
}

export function lookup(db: Sqlite, publicId: string) {
  return db
    .prepare(
      'SELECT kind,source_key,public_id AS publicId,revision,deleted FROM sync_records WHERE public_id=?',
    )
    .get(publicId) as Metadata | undefined;
}

// Batch by table, including compound keys. Only the static column allowlist enters SQL.
export function readRows(db: Sqlite, records: Metadata[]) {
  const data = new Map<string, Data>();
  for (const kind of new Set(records.map((r) => r.kind))) {
    const keys = records.filter((r) => r.kind === kind && !r.deleted).map((r) => r.source_key);
    if (!keys.length) continue;
    const [primary, fields] = replicated[kind];
    const join = primary
      .split(' ')
      .map((column, i) => `t.${column}=json_extract(k.value,'$[${i}]')`)
      .join(' AND ');
    const select = [primary, fields]
      .join(' ')
      .trim()
      .split(' ')
      .map((c) => 't.' + c)
      .join(',');
    // Count real transitions independently of title edits and the truncated
    // history display. An open Task may have been completed and reopened.
    const transitions =
      kind === 'tasks'
        ? `,${scheduleVersion} AS scheduleVersion,${priorMoves} AS priorMoves,
           CASE WHEN t.state='completed' THEN (SELECT CAST(json_extract(CASE WHEN json_valid(data) THEN data END,'$.profileId') AS INTEGER)
             FROM events WHERE entity_type='task' AND entity_id=t.id AND event_type='state_changed' ORDER BY id DESC LIMIT 1) END AS completionActor,
           ${taskStateVersion} AS stateVersion`
        : kind === 'projects'
          ? `,${projectCompletionDay('t')},${projectStateVersion('t')} AS stateVersion`
          : kind === 'chores'
            ? `,(SELECT CASE WHEN json_valid(data) THEN json_object(
                  'day',date(json_extract(data,'$.boundary.day')),
                  'first',date(json_extract(data,'$.boundary.first')),
                  'last',date(json_extract(data,'$.boundary.last')),
                  'count',CAST(json_extract(data,'$.boundary.count') AS INTEGER)) END
                FROM events WHERE entity_type='chore' AND entity_id=t.id AND event_type IN ('updated','paused','resumed') ORDER BY id DESC LIMIT 1) AS boundary,
                (SELECT count(*) FROM events WHERE entity_type='chore' AND entity_id=t.id AND event_type IN ('completed','reopened')) AS turnVersion`
            : kind === 'task_placements'
              ? ',' + placementMoves + ' AS moveVersion'
              : kind === 'task_projects'
                ? ',' + projectMoves + ' AS moveVersion'
                : '';
    const rows = db
      .prepare(
        `SELECT k.value AS source_key,${select}${transitions} FROM json_each(?) k JOIN ${kind} t ON ${join}`,
      )
      .all(JSON.stringify(keys)) as (Data & { source_key: string })[];
    for (const { source_key, ...row } of rows) data.set(kind + source_key, row);
  }
  return records.map(({ kind, publicId, revision, deleted, source_key }) => {
    const value = deleted ? null : data.get(kind + source_key);
    if (value === undefined) throw new Error('Missing replicated record');
    return { kind, publicId, revision, value };
  });
}

export function pull(db: Sqlite, request: Pull, identity?: Identity) {
  return db
    .transaction(() => {
      const { since, page, limit = 250 } = request;
      let state = status(db);
      if (
        (identity && !matches(state, identity)) ||
        (!identity && (since !== null || page)) ||
        (since !== null && since > state.cursor)
      )
        return { error: 'bootstrap_required' } as const;
      const day = today(db);
      if (!page) {
        // These rows normally materialize when a user opens Now. A sync-only
        // client must also see today's chores and each profile's current order.
        new Chores(db).due(null, day);
        const planning = new Planning(db);
        for (const profile of listProfiles(db)) planning.view(profile.id, day);
        state = status(db);
      }
      // Stage the entire set before publishing it. A change between pages invalidates
      // the staging area only. Restart at the last fully applied cursor.
      if (page && (page.through !== state.cursor || page.after <= (since ?? 0) || page.after >= state.cursor))
        return { error: 'restart_pull' } as const;
      const rows = db
        .prepare(
          `SELECT kind,source_key,public_id AS publicId,revision,deleted,pull_cursor FROM sync_records
      WHERE pull_cursor>? AND (? OR deleted=0) ORDER BY pull_cursor LIMIT ?`,
        )
        .all(page?.after ?? since ?? 0, Number(since !== null), limit + 1) as (Metadata & {
        pull_cursor: number;
      })[];
      const more = rows.length > limit;
      if (more) rows.pop();
      const zone = (db.prepare("SELECT value FROM settings WHERE key='timezone'").get() as { value: string })
        .value;
      let timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      try {
        if (zone !== 'local')
          timeZone = new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone;
      } catch {
        /* Match the existing local fallback. */
      }
      return {
        serverId: state.serverId,
        generation: state.generation,
        day,
        timeZone,
        preferences: Object.fromEntries(
          (
            db
              .prepare(
                "SELECT key,value FROM settings WHERE key IN ('theme','focus_layout','daily_capacity_minutes')",
              )
              .all() as { key: string; value: string }[]
          ).map((r) => [r.key, r.value]),
        ),
        records: withHistory(db, readRows(db, rows)),
        next: more ? { through: state.cursor, after: rows.at(-1)!.pull_cursor } : null,
        cursor: more ? null : state.cursor,
      };
    })
    .immediate();
}

// Only the event type and timestamp are displayed. Never replicate event payloads.
function withHistory(db: Sqlite, records: ReturnType<typeof readRows>) {
  const ids = records.filter((r) => r.kind === 'tasks' && r.value).map((r) => Number(r.value!.id));
  if (!ids.length) return records;
  const history = recentTaskHistory(db, ids, 'sync');
  const grouped = new Map<number, typeof history>();
  for (const event of history) {
    if (!grouped.has(event.entity_id)) grouped.set(event.entity_id, []);
    grouped.get(event.entity_id)!.push(event);
  }
  return records.map((r) =>
    r.kind === 'tasks' && r.value
      ? {
          ...r,
          value: { ...r.value, history: grouped.get(Number(r.value.id)) ?? [] } as Record<
            string,
            Data[string] | typeof history
          >,
        }
      : r,
  );
}
