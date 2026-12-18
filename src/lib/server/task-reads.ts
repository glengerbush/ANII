import type Database from 'better-sqlite3';
import {database} from './db';
import type {TaskState} from '$lib/domain/rules';

type Dependency = {
  task_id:number; prerequisite_task_id:number; source_message_id:number|null; confidence:number|null;
  created_at:string; title:string; state:TaskState;
};
type TaskEvent = {id:number; entity_type:string; entity_id:number; event_type:string; data:string; created_at:string};
export type TaskMetadata = {prerequisites:Dependency[]; dependents:Dependency[]; history:TaskEvent[]};

/** Hydrate the metadata of a Task selection in three reads, independent of selection size.
 * History is bounded per task, not across the selection. View selection/order remain with callers.
 */
export function taskMetadata(tasks:readonly {id:number}[],db:Database.Database=database.sqlite):Record<number,TaskMetadata> {
  const ids=[...new Set(tasks.map(task=>task.id))];
  const result:Record<number,TaskMetadata>=Object.fromEntries(ids.map(id=>[id,{prerequisites:[],dependents:[],history:[]}]));
  if (!ids.length) return result;
  const selected=JSON.stringify(ids);
  const prerequisites=db.prepare(`SELECT d.*,t.title,t.state FROM dependencies d JOIN tasks t ON t.id=d.prerequisite_task_id
    WHERE d.task_id IN (SELECT value FROM json_each(?)) ORDER BY d.task_id,d.prerequisite_task_id`).all(selected) as Dependency[];
  const dependents=db.prepare(`SELECT d.*,t.title,t.state FROM dependencies d JOIN tasks t ON t.id=d.task_id
    WHERE d.prerequisite_task_id IN (SELECT value FROM json_each(?)) ORDER BY d.task_id,d.prerequisite_task_id`).all(selected) as Dependency[];
  const history=recentTaskHistory(db,ids,'full');
  for (const row of prerequisites) result[row.task_id].prerequisites.push(row);
  for (const row of dependents) result[row.prerequisite_task_id].dependents.push(row);
  for (const row of history) result[row.entity_id].history.push(row);
  return result;
}

// Sync reads an explicit subset. Event payloads stay on the server.
type HistoryEntry = Pick<TaskEvent,'id'|'entity_id'|'event_type'|'created_at'>;
export function recentTaskHistory(db:Database.Database, ids:number[], mode:'sync'): HistoryEntry[];
export function recentTaskHistory(db:Database.Database, ids:number[], mode:'full'): TaskEvent[];
export function recentTaskHistory(db:Database.Database, ids:number[], mode:'sync'|'full'): HistoryEntry[] {
  if(!ids.length)return [];
  const fields=mode==='sync'?'id,entity_id,event_type,created_at':'id,entity_type,entity_id,event_type,data,created_at';
  return db.prepare(`SELECT ${fields} FROM (
    SELECT ${fields},row_number() OVER(PARTITION BY entity_id ORDER BY id DESC) AS task_rank
    FROM events WHERE entity_type='task' AND entity_id IN (SELECT value FROM json_each(?))
  ) WHERE task_rank<=20 ORDER BY id DESC`).all(JSON.stringify(ids)) as HistoryEntry[];
}

// Only explicit moves count. A neighbor moving past this Task can change
// its numeric position without changing the user's intent for this Task.
export const placementMoves = `(SELECT count(*) FROM events WHERE entity_type='plan'
  AND entity_id=t.task_id AND event_type IN ('moved','backlog_moved')
  AND json_extract(CASE WHEN json_valid(data) THEN data END,'$.profileId')=t.profile_id)`;

export function backlogVersions(person:number,db:Database.Database,ids:number[]) {
  const rows=db.prepare(`SELECT task_id, ${placementMoves} AS version
    FROM task_placements t WHERE profile_id=? AND task_id IN (SELECT value FROM json_each(?))`)
    .all(person,JSON.stringify(ids)) as {task_id:number; version:number}[];
  return new Map(rows.map(r=>[r.task_id,r.version]));
}

// SQLite equivalent of projectOrder, shared by list, next Task and move review.
export function projectOrderSql(link: 'project_tp' | 'ntp' | 't', task: 't' | 'n' | 'task') {
  return `${link}.position,${task}.created_at DESC,${task}.id DESC`;
}
