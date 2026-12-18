import type { Entity, Observations, Row } from '$lib/domain/observation';
import type { Chores } from '../chores';
import type { Planning } from '../planning';
import type { Sqlite } from '../repository';
import { projectMoves, publicKey } from '../db/sync-migration';
import { lookup, readRows } from './read';
import { placementMoves, projectOrderSql } from '../task-reads';

// Never reuse between commands. A later command in the same push must see
// the writes of earlier successful commands and none of a rolled-back one.
export class ConflictReads implements Observations {
  private records = new Map<string, Row>();
  constructor(
    private db: Sqlite,
    private planning: Planning,
    private chores: Chores,
  ) {}
  get(kind: Entity, key: string): Row {
    const cacheKey = kind + key;
    const cached = this.records.get(cacheKey);
    if (cached) return cached;
    const meta = lookup(this.db, key);
    if (!meta || meta.deleted || meta.kind !== kind) throw Error('Missing ' + kind + '.');
    const row = { ...readRows(this.db, [meta])[0].value, key, rev: meta.revision };
    this.records.set(cacheKey, row);
    return row;
  }
  keyFor(kind: Entity, id: number) {
    const key = publicKey(this.db, kind, id);
    if (typeof key !== 'string') throw Error('Missing ' + kind + '.');
    return key;
  }
  person(key: string): number {
    return this.get('profiles', key).id;
  }
  schedule(id: number) {
    return this.db.prepare('SELECT start_date,assignee_id FROM task_schedules WHERE task_id=?').get(id) as
      { start_date: string; assignee_id: number | null } | undefined;
  }
  dismissedProfiles(taskId: number, day: string) {
    return this.db.prepare('SELECT profile_id FROM task_day_hides WHERE task_id=? AND hide_date=?')
      .pluck().all(taskId, day) as number[];
  }
  projectMembers(id: number) {
    return this.db
      .prepare(
        `SELECT r.public_id FROM task_projects l JOIN sync_records r
      ON r.kind='tasks' AND r.source_key=json_array(l.task_id) AND r.deleted=0 WHERE l.project_id=?`,
      )
      .pluck()
      .all(id) as string[];
  }
  labels(task: number) {
    return this.db
      .prepare(
        `SELECT r.public_id FROM task_projects l JOIN sync_records r
      ON r.kind='projects' AND r.source_key=json_array(l.project_id) AND r.deleted=0 WHERE l.task_id=?`,
      )
      .pluck()
      .all(task) as string[];
  }
  dependencies(task: number) {
    return this.db
      .prepare(
        `SELECT t.public_id||'/'||p.public_id FROM dependencies d
      JOIN sync_records t ON t.kind='tasks' AND t.source_key=json_array(d.task_id) AND t.deleted=0
      JOIN sync_records p ON p.kind='tasks' AND p.source_key=json_array(d.prerequisite_task_id) AND p.deleted=0
      WHERE d.task_id=? OR d.prerequisite_task_id=?`,
      )
      .pluck()
      .all(task, task) as string[];
  }
  linked(task: number, kind: 'projects' | 'tasks', id: number) {
    const sql =
      kind === 'projects'
        ? 'SELECT 1 FROM task_projects WHERE task_id=? AND project_id=?'
        : 'SELECT 1 FROM dependencies WHERE task_id=? AND prerequisite_task_id=?';
    return !!this.db.prepare(sql).get(task, id);
  }
  projectGroup(id: number) {
    return this.db
      .prepare(
        `SELECT t.task_id, ${projectMoves} AS moveVersion FROM task_projects t JOIN tasks task ON task.id=t.task_id
      WHERE t.project_id=? AND task.state='open' ORDER BY ${projectOrderSql('t','task')}`,
      )
      .all(id) as { task_id: number; moveVersion: number }[];
  }
  moveVersion(person: number, task: number) {
    return Number(
      this.db
        .prepare(`SELECT ${placementMoves} FROM task_placements t WHERE profile_id=? AND task_id=?`)
        .pluck()
        .get(person, task) ?? 0,
    );
  }
  placements(person: number, day: string) {
    return this.planning.preview(person, day);
  }
  assignees(id: number) {
    return this.chores.assignees(id);
  }
  outstanding(id: number) {
    return this.chores.outstanding(id);
  }
  occurrence(a: Row) {
    const row = this.db
      .prepare('SELECT * FROM chore_occurrences WHERE chore_id=? AND due_date=?')
      .get(this.get('chores', a.target).id, a.due) as Row | undefined;
    if (!row) throw Error('This chore occurrence changed.');
    return row;
  }
}
