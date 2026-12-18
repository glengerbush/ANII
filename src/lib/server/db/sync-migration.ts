import type Database from 'better-sqlite3';

type Db = Database.Database;
// Project history uses the action day. Older events have only the SQLite timestamp.
export function projectCompletionDay(alias: 'p' | 't') {
  return `CASE WHEN ${alias}.state='archived' THEN
    (SELECT CASE WHEN json_valid(data) THEN date(json_extract(data,'$.day')) END
     FROM events WHERE entity_type='project' AND entity_id=${alias}.id AND event_type IN ('completed','reopened')
     ORDER BY id DESC LIMIT 1) END AS completion_day`;
}

export const syncTables = ['sync_meta', 'sync_records', 'sync_receipts'] as const;

// Explicit wire allowlist. Never copy AI history, credentials, events or arbitrary settings.
export const replicated = {
  profiles: ['id', 'name color created_at'],
  projects: ['id', 'name color state created_at completed_at'],
  tasks: [
    'id',
    'title details state duration_bucket due_at created_at updated_at completed_at remaining_effort_minutes lead_time_days creator_id',
  ],
  task_projects: ['task_id project_id', 'position created_at'],
  task_schedules: ['task_id', 'start_date assignee_id'],
  task_day_hides: ['task_id profile_id hide_date', ''],
  task_placements: ['profile_id task_id', 'position focus_position queued'],
  task_completions: ['profile_id day_date task_id', 'completed_at'],
  dependencies: ['task_id prerequisite_task_id', 'created_at'],
  chores: ['id', 'title notes rule active revision generated_through next_assignee created_at'],
  chore_assignees: ['chore_id profile_id', 'position'],
  chore_occurrences: [
    'id',
    'chore_id due_date last_due_date occurrence_count assignee_id completed_at completed_by revision',
  ],
} as const;
export type Kind = keyof typeof replicated;

// A bound JS number can become a SQLite REAL. JSON source keys for
// integer IDs must always be "[1]", never "[1.0]".
export function publicKey(db: Db, kind: 'tasks' | 'projects' | 'profiles' | 'chores', id: number) {
  if (!Number.isSafeInteger(id) || id < 1) return;
  return db.prepare('SELECT public_id FROM sync_records WHERE kind=? AND source_key=? AND deleted=0')
    .pluck().get(kind, JSON.stringify([id])) as string | undefined;
}

export function migrateSync(db: Db) {
  db.exec(`
    CREATE TABLE sync_meta (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1),
      server_id TEXT NOT NULL, generation TEXT NOT NULL, cursor INTEGER NOT NULL
    );
    INSERT INTO sync_meta VALUES(1,lower(hex(randomblob(16))),lower(hex(randomblob(16))),0);
    CREATE TABLE sync_records (
      kind TEXT NOT NULL, source_key TEXT NOT NULL,
      public_id TEXT NOT NULL UNIQUE DEFAULT (lower(hex(randomblob(16)))),
      revision INTEGER NOT NULL UNIQUE, deleted INTEGER NOT NULL,
      PRIMARY KEY(kind,source_key)
    );
    CREATE TABLE sync_receipts (
      operation_id TEXT PRIMARY KEY, digest TEXT NOT NULL, outcome TEXT NOT NULL
    );
  `);
  // Track only identity and latest revision. SQLite rolls these writes back along
  // with domain changes, including cascading deletes and writes from older routes.
  for (const [kind, [key]] of Object.entries(replicated)) {
    const columns = key.split(' ');
    const source = (prefix: string) => 'json_array(' + columns.map((c) => prefix + c).join(',') + ')';
    db.exec(`
      INSERT INTO sync_records(kind,source_key,revision,deleted)
        SELECT '${kind}',${source('')},cursor+row_number() OVER (ORDER BY ${columns.join(',')}),0
        FROM ${kind},sync_meta;
      UPDATE sync_meta SET cursor=coalesce((SELECT max(revision) FROM sync_records),0);`);
    for (const action of ['INSERT', 'UPDATE', 'DELETE']) {
      const deleted = action === 'DELETE';
      db.exec(`
        CREATE TRIGGER sync_${kind}_${action} AFTER ${action} ON ${kind}
        BEGIN
          UPDATE sync_meta SET cursor=cursor+1;
          INSERT INTO sync_records(kind,source_key,revision,deleted)
            VALUES('${kind}',${source(deleted ? 'OLD.' : 'NEW.')},(SELECT cursor FROM sync_meta),${Number(deleted)})
          ON CONFLICT(kind,source_key) DO UPDATE SET revision=excluded.revision,deleted=excluded.deleted;
        END;`);
    }
  }
  db.exec(`CREATE TRIGGER sync_timezone AFTER UPDATE OF value ON settings
    WHEN NEW.key='timezone' AND OLD.value<>NEW.value
    BEGIN UPDATE sync_meta SET cursor=cursor+1; END;`);
  migrateTaskHistory(db, false);
}

// Content revisions guard edits. A new history entry only needs to move its
// Task forward in the download order. Keep one indexed position per record.
export function migrateTaskHistory(db: Db, refreshExisting = true) {
  db.exec(`
    ALTER TABLE sync_records ADD COLUMN history_cursor INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE sync_records ADD COLUMN pull_cursor INTEGER
      GENERATED ALWAYS AS (max(revision,history_cursor)) VIRTUAL;
    CREATE UNIQUE INDEX sync_pull_order ON sync_records(pull_cursor);
    CREATE INDEX task_history_recent ON events(entity_id,id DESC) WHERE entity_type='task';
    CREATE TRIGGER sync_task_history AFTER INSERT ON events
    WHEN NEW.entity_type='task' AND EXISTS (
      SELECT 1 FROM sync_records WHERE kind='tasks' AND source_key=json_array(NEW.entity_id) AND deleted=0
    )
    BEGIN
      UPDATE sync_meta SET cursor=cursor+1;
      UPDATE sync_records SET history_cursor=(SELECT cursor FROM sync_meta)
        WHERE kind='tasks' AND source_key=json_array(NEW.entity_id);
    END;`);
  // Existing replicas may already have missed events. Redeliver each live
  // Task once without changing identity, pending edit guards or receipts.
  if (refreshExisting)
    db.exec(`
    UPDATE sync_records SET history_cursor=(SELECT cursor FROM sync_meta)+revision
      WHERE kind='tasks' AND deleted=0;
    UPDATE sync_meta SET cursor=max(cursor,coalesce((SELECT max(pull_cursor) FROM sync_records),0));`);
}

/** Call between deleting and re-inserting domain data inside the restore transaction. */
export function resetSync(db: Db) {
  db.exec(`
    UPDATE sync_meta SET generation=lower(hex(randomblob(16))),cursor=0;
    DELETE FROM sync_records;
    DELETE FROM sync_receipts;`);
}

// A Project has its own shared order, independent of every other Project
// containing the same Task. Only explicit moves count, never renumbering.
const movedTask = "json_extract(CASE WHEN json_valid(data) THEN data END,'$.taskId')";
// Read the full event stream, including deleted Schedules and detached
// memberships. Neither a tombstone nor the 20-entry display history suffices.
export function projectStateVersion(alias: 'p' | 't') {
  return `(SELECT count(*) FROM events WHERE entity_type='project' AND entity_id=${alias}.id
    AND event_type IN ('completed','reopened'))`;
}
export const taskStateVersion = `(SELECT count(*) FROM events
  WHERE entity_type='task' AND event_type='state_changed' AND entity_id=t.id)`;
export const scheduleVersion = `(SELECT count(*) FROM events
  WHERE entity_type='task' AND event_type IN ('scheduled','unscheduled') AND entity_id=t.id)`;
export const priorMoves = `(SELECT json_group_object(project, moves) FROM (
  SELECT entity_id AS project, count(*) AS moves FROM events
  WHERE entity_type='project' AND event_type='task_moved' AND ${movedTask}=t.id
  GROUP BY entity_id))`;

export function prepareTaskVersions(db: Db) {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='schedule_history'").get()) return;
  db.transaction(() => {
    db.exec(`CREATE INDEX schedule_history ON events(entity_id)
        WHERE entity_type='task' AND event_type IN ('scheduled','unscheduled');
      CREATE INDEX task_project_move_history ON events(${movedTask},entity_id)
        WHERE entity_type='project' AND event_type='task_moved';
      UPDATE sync_records SET history_cursor=(SELECT cursor FROM sync_meta)+revision
        WHERE kind='tasks' AND deleted=0 AND source_key IN (
          SELECT json_array(entity_id) FROM events WHERE entity_type='task' AND event_type IN ('scheduled','unscheduled')
          UNION SELECT json_array(${movedTask}) FROM events WHERE entity_type='project' AND event_type='task_moved'
        );
      UPDATE sync_meta SET cursor=max(cursor,coalesce((SELECT max(pull_cursor) FROM sync_records),0));`);
  })();
}
export const projectMoves = `(SELECT count(*) FROM events
  WHERE entity_type='project' AND event_type='task_moved'
    AND entity_id=t.project_id AND ${movedTask}=t.task_id)`;

export function prepareProjectMoves(db: Db) {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='project_move_history'").get()) return;
  db.transaction(() => {
    db.exec(`CREATE INDEX project_move_history ON events(entity_id,${movedTask})
        WHERE entity_type='project' AND event_type='task_moved';
      UPDATE sync_records SET history_cursor=(SELECT cursor FROM sync_meta)+revision
        WHERE kind='task_projects' AND deleted=0 AND source_key IN (
          SELECT json_array(${movedTask},entity_id) FROM events
          WHERE entity_type='project' AND event_type='task_moved'
        );
      UPDATE sync_meta SET cursor=max(cursor,coalesce((SELECT max(pull_cursor) FROM sync_records),0));`);
  })();
}
