import { prerequisiteContext } from './prerequisites';
import { checkProjectCompletion, checkProjectDeletion, checkedProjectName } from '$lib/domain/project-intent';
import { scheduledOrder } from '$lib/domain/task-search';
import type { MoveAnchor } from '../domain/placements';
import { moveProjectSlots, type ProjectSlot } from '../domain/project-order';
import { backlogVersions, projectOrderSql } from './task-reads';
import { planId } from '$lib/domain/plan-identity';
import { effortEstimate, leadEstimate, taskTitle } from '$lib/domain/task-edit';
import { Chores } from './chores';
import { choreRuleSchema } from '$lib/domain/chores';
import { DEFAULT_AI_TIMEOUT_SECONDS, validAiTimeout } from '$lib/ai';
import type Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { tasks as tasksTable } from './db/schema';
import { database } from './db';
import { resetSync, taskStateVersion, scheduleVersion, projectMoves, projectCompletionDay, projectStateVersion } from './db/sync-migration';
import { calendarDate, historyDates, validDate, shiftDate } from '$lib/calendar';
import {Planning,currentDate,type Placement} from './planning';
import { nowWarnings } from '../domain/now-warnings';
import { projectMembershipBlock, type TaskState } from '$lib/domain/rules';
import { z } from 'zod';
import { forecastDeadlines, type DeadlineEdge, type DeadlineTask } from '$lib/domain/deadlines';

export type Sqlite = Database.Database;
export type TaskView = {
  key: string;
  scheduleVersion: number;
  stateVersion: number;
  id: number; creator_id: number | null; title: string; details: string; state: TaskState; project_id: number | null; project_name: string | null;
  project_ids: number[]; project_names: string[];
  remaining_effort_minutes:number|null; lead_time_days:number;
  duration_bucket: string | null; due_at: string | null; created_at: string; updated_at: string; completed_at: string | null;
  otherQueueOwner?:string; blocked: number; section?: 'focus' | 'also'; position?: number; start_date:string|null; assignee_id:number|null; assignee_name:string|null;
};
const sqlite = database.sqlite;
export const DEFAULT_PROFILE_ID = 1;
export type Profile = { id:number; name:string; color:string|null; created_at:string };
export function listProfiles(db:Sqlite=sqlite):Profile[]{return db.prepare(`SELECT * FROM profiles ORDER BY name COLLATE NOCASE,id`).all() as Profile[];}
export function getProfile(id:number,db:Sqlite=sqlite):Profile|undefined{return db.prepare(`SELECT * FROM profiles WHERE id=?`).get(id) as Profile|undefined;}
function profileName(name:string,db:Sqlite,exceptId?:number){
  const clean=name.trim();
  if(!clean)throw new Error('Profile name is required');
  if(clean.length>80)throw new Error('Profile name must be 80 characters or fewer');
  if(db.prepare(`SELECT 1 FROM profiles WHERE name=? COLLATE NOCASE AND id<>?`).get(clean,exceptId??-1))throw new Error('Profile name already exists');
  return clean;
}
export function fallbackProfileId(db:Sqlite=sqlite):number{
  const profile=getProfile(DEFAULT_PROFILE_ID,db)??listProfiles(db)[0];
  if(!profile)throw new Error('At least one profile is required');
  return profile.id;
}
export function createProfile(name:string,db:Sqlite=sqlite):number{return db.transaction(()=>{
  const clean=profileName(name,db);const result=db.prepare(`INSERT INTO profiles(name) VALUES(?)`).run(clean);
  const id=Number(result.lastInsertRowid);event(db,'profile',id,'created',{name:clean});return id;
})();}
export function renameProfile(id:number,name:string,db:Sqlite=sqlite){return db.transaction(()=>{
  const profile=getProfile(id,db);if(!profile)throw new Error('Profile no longer exists. Reload and try again.');
  const clean=profileName(name,db,id);
  if(clean!==profile.name){db.prepare(`UPDATE profiles SET name=? WHERE id=?`).run(clean,id);event(db,'profile',id,'renamed',{from:profile.name,to:clean});}
  return clean;
}).immediate();}
export function deleteProfile(id:number,confirmation:string,db:Sqlite=sqlite){return db.transaction(()=>{
  const profile=getProfile(id,db);if(!profile)throw new Error('Profile no longer exists. Reload and try again.');
  if(confirmation!==profile.name)throw new Error('Type the profile name exactly to confirm deletion.');
  if(listProfiles(db).length<=1)throw new Error('Keep at least one profile. Create another before deleting this one.');
  new Chores(db).removeProfile(id);
  db.prepare(`DELETE FROM profiles WHERE id=?`).run(id);
  event(db,'profile',id,'deleted',{name:profile.name});
  return {name:profile.name,fallbackId:fallbackProfileId(db)};
}).immediate();}
export function today(db:Sqlite=sqlite):string {return currentDate(db);}
export function assertCurrentDate(date:string|undefined,db:Sqlite=sqlite){
  const current=today(db);
  if(date!==undefined&&date!==current)throw new Error('The date changed. Reload before making changes.');
  return current;
}
export function currentPlanId(db:Sqlite=sqlite) {
  return planId(db.prepare('SELECT server_id serverId,generation FROM sync_meta').get() as {serverId:string;generation:string});
}
// Single Task reads also run against backups made before sync was installed.
const taskColumns = `s.start_date,s.assignee_id,assignee.name assignee_name,${scheduleVersion} AS scheduleVersion,${taskStateVersion} AS stateVersion,
  (SELECT json_group_array(id) FROM (SELECT tp.project_id id FROM task_projects tp JOIN projects p ON p.id=tp.project_id WHERE tp.task_id=t.id ORDER BY p.name COLLATE NOCASE,p.id)) project_ids,
  (SELECT json_group_array(name) FROM (SELECT p.name FROM task_projects tp JOIN projects p ON p.id=tp.project_id WHERE tp.task_id=t.id ORDER BY p.name COLLATE NOCASE,p.id)) project_names,
  (SELECT group_concat(name,' · ') FROM (SELECT p.name FROM task_projects tp JOIN projects p ON p.id=tp.project_id WHERE tp.task_id=t.id ORDER BY p.name COLLATE NOCASE,p.id)) project_name,
  EXISTS(
  SELECT 1 FROM dependencies d JOIN tasks pre ON pre.id=d.prerequisite_task_id
  WHERE d.task_id=t.id AND pre.state <> 'completed'
) blocked FROM tasks t LEFT JOIN task_schedules s ON s.task_id=t.id LEFT JOIN profiles assignee ON assignee.id=s.assignee_id`;
const taskSelect = `SELECT t.*,
  (SELECT public_id FROM sync_records WHERE kind='tasks' AND source_key=json_array(t.id) AND deleted=0) key,
  ${taskColumns}`;
type TaskRow=Omit<TaskView,'project_ids'|'project_names'>&{project_ids:string;project_names:string};
function taskView<T extends Omit<TaskRow,'key'>>(row:T){return {...row,project_ids:JSON.parse(row.project_ids||'[]'),project_names:JSON.parse(row.project_names||'[]')};}
function taskViews(rows:TaskRow[]):TaskView[]{return rows.map(taskView);}
export function scheduleTask(taskId:number,startDate:string,assigneeId:number|null,db:Sqlite=sqlite){
  new Planning(db).schedule(taskId,{startDate,assigneeId});
}
export function assignTask(taskId:number,assigneeId:number|null|'none',startDate?:string,db:Sqlite=sqlite){new Planning(db).assign(taskId,assigneeId,startDate);}
export function unscheduleTask(taskId:number,db:Sqlite=sqlite){new Planning(db).schedule(taskId,null);}
export function getScheduledTasks(start:string,end:string,profileId:number|null,db:Sqlite=sqlite):TaskView[]{
  return taskViews(db.prepare(`${taskSelect} WHERE t.state<>'dropped' AND s.start_date BETWEEN ? AND ? ${profileId===null?'':'AND (s.assignee_id=? OR s.assignee_id IS NULL)'} `).all(start,end,...(profileId===null?[]:[profileId])) as TaskRow[]).sort(scheduledOrder);
}
function placementViews(placements:Placement[],profileId:number,db:Sqlite,visible?:TaskView[]) {
  const tasks=visible??taskViews(db.prepare(`${taskSelect} WHERE t.id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(placements.map(p=>p.taskId))) as TaskRow[]);
  const byId=new Map(tasks.map(task=>[task.id,task]));
  const versions=backlogVersions(profileId,db,placements.map(p=>p.taskId));
  return placements.map(p=>({...byId.get(p.taskId)!,moveVersion:versions.get(p.taskId)??0,queued:p.queued,section:p.section,position:p.position}));
}
export function getNow(date:string|undefined=undefined,db:Sqlite=sqlite,profileId=fallbackProfileId(db)){
  return placementViews(new Planning(db).view(profileId,date).now,profileId,db);
}
export function withQueueOwners<T extends TaskView>(tasks:T[],profileId:number,date:string,db:Sqlite=sqlite){
  const owners=new Planning(db).otherQueueOwners(profileId,date);
  return tasks.map(task=>({...task,otherQueueOwner:owners.get(task.id)}));
}
export function getOrderedBacklog(filters:Parameters<typeof getBacklog>[0]={},db:Sqlite=sqlite,profileId=fallbackProfileId(db),date?:string){
  const tasks=getBacklog(filters,db);
  const visible=new Set(tasks.map(task=>task.id));
  const day=date??today(db);
  const rows=placementViews(new Planning(db).view(profileId,day).backlog.filter(p=>visible.has(p.taskId)),profileId,db,tasks);
  return withQueueOwners(rows,profileId,day,db);
}
export function moveBacklog(taskId:number,anchorId:number,edge:'before'|'after',group:'queued'|'unqueued',date:string|undefined=undefined,db:Sqlite=sqlite,profileId=fallbackProfileId(db)){
  new Planning(db).moveBacklog(profileId,taskId,anchorId,edge,group,date);
}
export function getCompletedNow(date:string|undefined=undefined,db:Sqlite=sqlite,profileId=fallbackProfileId(db)):TaskView[]{
  date??=today(db);
  return taskViews(db.prepare(`${taskSelect} JOIN task_completions c ON c.task_id=t.id WHERE c.profile_id=? AND c.day_date=? AND t.state='completed' ORDER BY c.completed_at DESC,t.id DESC`).all(profileId,date) as TaskRow[]);
}
export type CompletedHistoryTask=TaskView&{completion_day:string;day_completed_at:string};
export function getCompletedHistory(filters:{date?:string;q?:string;project?:number}={},db:Sqlite=sqlite,profileId=fallbackProfileId(db)):CompletedHistoryTask[]{
  const where=["t.state='completed'",'c.profile_id=?'];const values:unknown[]=[profileId];
  if(filters.date){where.push('c.day_date=?');values.push(filters.date);}
  if(filters.q){where.push('matches_task_text(t.title,t.details,?)');values.push(filters.q);}
  if(filters.project){where.push('EXISTS(SELECT 1 FROM task_projects tp WHERE tp.task_id=t.id AND tp.project_id=?)');values.push(filters.project);}
  const select=taskSelect.replace('SELECT t.*','SELECT t.*,c.day_date completion_day,c.completed_at day_completed_at');
  return taskViews(db.prepare(`${select} JOIN task_completions c ON c.task_id=t.id WHERE ${where.join(' AND ')} ORDER BY c.day_date DESC,c.completed_at DESC,t.id DESC`).all(...values) as TaskRow[]) as CompletedHistoryTask[];
}
export function getBacklog(filters: {q?:string; project?:number|'none'; state?:string; due?:boolean; assignee?:number|'everyone'|'unassigned'; creator?:number|'unknown'} = {}, db: Sqlite = sqlite): TaskView[] {
  const completed=filters.state==='completed';
  const where = [completed?`t.state='completed'`:`t.state NOT IN ('completed','dropped')`]; const args: unknown[] = [];
  if(filters.q){where.push('matches_task_text(t.title,t.details,?)');args.push(filters.q);}
  if (filters.project==='none') where.push('NOT EXISTS(SELECT 1 FROM task_projects filter_tp WHERE filter_tp.task_id=t.id)');
  else if (filters.project) { where.push(`EXISTS(SELECT 1 FROM task_projects filter_tp WHERE filter_tp.task_id=t.id AND filter_tp.project_id=?)`); args.push(filters.project); }
  if (filters.state === 'blocked') where.push(`EXISTS(SELECT 1 FROM dependencies d JOIN tasks pre ON pre.id=d.prerequisite_task_id WHERE d.task_id=t.id AND pre.state <> 'completed')`);
  if (filters.due) where.push(`t.due_at IS NOT NULL`);
  if (filters.assignee==='everyone') where.push('s.task_id IS NOT NULL AND s.assignee_id IS NULL');
  else if (filters.assignee==='unassigned') where.push('s.task_id IS NULL');
  else if (filters.assignee) {where.push('s.assignee_id=?');args.push(filters.assignee);}
  if (filters.creator==='unknown') where.push('t.creator_id IS NULL');
  else if (filters.creator) {where.push('t.creator_id=?');args.push(filters.creator);}
  const rows=db.prepare(`${taskSelect} WHERE ${where.join(' AND ')} ORDER BY ${completed?'t.completed_at DESC,t.id DESC':'t.created_at DESC'}`).all(...args) as TaskRow[];
  return taskViews(rows);
}
export function getProjectTasks(projectId:number,db:Sqlite=sqlite){
  const select=taskSelect.replace('SELECT t.*','SELECT t.*,project_tp.moveVersion');
  const rows=db.prepare(`${select} JOIN (
    SELECT t.task_id,t.position,${projectMoves} AS moveVersion FROM task_projects t WHERE t.project_id=?
  ) project_tp ON project_tp.task_id=t.id
  ORDER BY CASE t.state WHEN 'open' THEN 0 WHEN 'completed' THEN 1 ELSE 2 END,${projectOrderSql('project_tp','t')}`)
    .all(projectId) as (TaskRow & {moveVersion:number})[];
  return rows.map(taskView);
}
export function getTask(id:number, db: Sqlite=sqlite): Omit<TaskView,'key'> | undefined { const row=db.prepare(`SELECT t.*,${taskColumns} WHERE t.id=?`).get(id) as Omit<TaskRow,'key'>|undefined;return row?taskView(row):undefined; }
function event(db:Sqlite, entityType:string, entityId:number|null, eventType:string, data:unknown={}) { db.prepare(`INSERT INTO events(entity_type,entity_id,event_type,data) VALUES(?,?,?,?)`).run(entityType,entityId,eventType,JSON.stringify(data)); }
function normalizeProjectIds(projectIds:number[]){const ids=[...new Set(projectIds)];if(ids.some((id)=>!Number.isInteger(id)||id<=0))throw new Error('Invalid project');return ids;}
function appendProjectTask(taskId:number,projectId:number,db:Sqlite){
  return db.prepare(`INSERT OR IGNORE INTO task_projects(task_id,project_id,position)
    SELECT ?,?,coalesce(max(position),-1)+1 FROM task_projects WHERE project_id=?`).run(taskId,projectId,projectId);
}
export function moveProjectTask(projectId:number,taskId:number,anchorId:number,edge:'before'|'after',db:Sqlite=sqlite){
  db.transaction(()=>{
    const slots=db.prepare(`SELECT tp.task_id,tp.position,t.state,t.created_at
      FROM task_projects tp JOIN tasks t ON t.id=tp.task_id WHERE tp.project_id=?`).all(projectId) as ProjectSlot[];
    const ordered=moveProjectSlots(slots,taskId,anchorId,edge);
    if(!ordered.length)return;
    const update=db.prepare('UPDATE task_projects SET position=? WHERE project_id=? AND task_id=?');
    ordered.forEach((row,position)=>update.run(position,projectId,row.task_id));
    event(db,'project',projectId,'task_moved',{taskId,anchorId,edge});
  })();
}
export function checkProjectMembership(taskId:number|null,ids:number[],db:Sqlite) {
  if(!ids.length)return;
  const rows=db.prepare(`SELECT p.state, l.task_id IS NOT NULL linked FROM projects p
    LEFT JOIN task_projects l ON l.project_id=p.id AND l.task_id=?
    WHERE p.id IN (SELECT value FROM json_each(?))`).all(taskId,JSON.stringify(ids)) as {state:string;linked:number}[];
  if(rows.length!==new Set(ids).size)throw new Error('Project not found');
  for(const row of rows){
    const blocked=projectMembershipBlock(row.state,!!row.linked);
    if(blocked)throw new Error(blocked);
  }
}
export function setTaskProjects(taskId:number,projectIds:number[],db:Sqlite=sqlite){
  const ids=normalizeProjectIds(projectIds);
  db.transaction(()=>{
    if(!getTask(taskId,db))throw new Error('Task not found');
    checkProjectMembership(taskId,ids,db);
    db.prepare('DELETE FROM task_projects WHERE task_id=? AND project_id NOT IN (SELECT value FROM json_each(?))').run(taskId,JSON.stringify(ids));
    for(const id of ids)appendProjectTask(taskId,id,db);
    event(db,'task',taskId,'projects_changed',{projectIds:ids});
  })();
}
export function addTaskProject(taskId:number,projectId:number,db:Sqlite=sqlite){
  db.transaction(()=>{
    if(!getTask(taskId,db))throw new Error('Task not found');
    checkProjectMembership(taskId,[projectId],db);
    const result=appendProjectTask(taskId,projectId,db);
    if(!result.changes)throw new Error('Task already has this project');
    event(db,'task',taskId,'project_added',{projectId});
  })();
}
export function removeTaskProject(taskId:number,projectId:number,db:Sqlite=sqlite){db.transaction(()=>{const result=db.prepare(`DELETE FROM task_projects WHERE task_id=? AND project_id=?`).run(taskId,projectId);if(result.changes!==1)throw new Error('Task is not in this project');event(db,'task',taskId,'project_removed',{projectId});})();}
type TaskEstimates={remainingEffortMinutes?:number|null;leadTimeDays?:number};
export function createTask(input:TaskEstimates & {title:string;details?:string;projectIds?:number[];projectId?:number|null;duration?:string|null;dueAt?:string|null}, db:Sqlite=sqlite, creatorId:number|null=null):number {
  return db.transaction(()=>{const title=taskTitle(input.title);
  const duration=input.duration&&['15m','30m','1h','2h+'].includes(input.duration)?input.duration as '15m'|'30m'|'1h'|'2h+':null;
  const result=drizzle(db).insert(tasksTable).values({creatorId,title,details:input.details??'',durationBucket:duration,dueAt:input.dueAt||null,remainingEffortMinutes:effortEstimate.parse(input.remainingEffortMinutes??null),leadTimeDays:leadEstimate.parse(input.leadTimeDays??0)}).run();
  const id=Number(result.lastInsertRowid);const projectIds=input.projectIds??(input.projectId?[input.projectId]:[]);if(projectIds.length)setTaskProjects(id,projectIds,db);event(db,'task',id,'created',input); return id;})();
}
export function updateTask(id:number,input:TaskEstimates & {title?:string;details?:string;projectIds?:number[];projectId?:number|null;duration?:string|null;dueAt?:string|null},db:Sqlite=sqlite){
  db.transaction(()=>{const old=getTask(id,db); if(!old) throw new Error('Task not found');
  const title=input.title===undefined ? old.title : taskTitle(input.title);
  db.prepare(`UPDATE tasks SET title=?,details=?,duration_bucket=?,due_at=?,remaining_effort_minutes=?,lead_time_days=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(title,input.details??old.details,input.duration===undefined?old.duration_bucket:(input.duration||null),input.dueAt===undefined?old.due_at:(input.dueAt||null),effortEstimate.parse(input.remainingEffortMinutes===undefined?old.remaining_effort_minutes:input.remainingEffortMinutes),leadEstimate.parse(input.leadTimeDays??old.lead_time_days),id);
  if(input.projectIds!==undefined)setTaskProjects(id,input.projectIds,db);else if(input.projectId!==undefined)setTaskProjects(id,input.projectId?[input.projectId]:[],db);
  // History displays which action occurred. Keep the note itself on the Task.
  const {details,...metadata}=input;
  event(db,'task',id,'updated',details===undefined ? metadata : {...metadata,notesChanged:true});})();
}
export function setTaskState(id:number,to:TaskState,db:Sqlite=sqlite,profileId=fallbackProfileId(db),completionDay?:string){
  new Planning(db).setState(id,to,profileId,completionDay);
}
export function deleteTask(id:number,db:Sqlite=sqlite){db.transaction(()=>{const task=getTask(id,db);if(!task)throw new Error('Task not found');db.prepare(`DELETE FROM tasks WHERE id=?`).run(id);event(db,'task',id,'deleted',{title:task.title,projectIds:task.project_ids});})();}
export function addToPlan(taskId:number,date:string|undefined=undefined,section:'focus'|'also'|undefined=undefined,db:Sqlite=sqlite,profileId=fallbackProfileId(db)){
  new Planning(db).queue(profileId,taskId,{date,section});
}
export function reorderPlan(taskId:number,direction:'up'|'down',date:string|undefined=undefined,db:Sqlite=sqlite,profileId=fallbackProfileId(db)){
  new Planning(db).reorderNow(profileId,taskId,direction,date);
}
export function movePlan(taskId:number,targetSection:'focus'|'also',targetPosition:number|MoveAnchor,date:string|undefined=undefined,db:Sqlite=sqlite,profileId=fallbackProfileId(db)){
  new Planning(db).moveNow(profileId,taskId,targetSection,targetPosition,date);
}
export function removeFromPlan(taskId:number,date:string|undefined=undefined,db:Sqlite=sqlite,profileId=fallbackProfileId(db)){
  new Planning(db).hide(profileId,taskId,date);
}
export function createAndPlan(title:string,section:'focus'|'also'='also',db:Sqlite=sqlite,profileId=fallbackProfileId(db)){ return db.transaction(()=>{const id=createTask({title},db,profileId); addToPlan(id,today(db),section,db,profileId); return id;})(); }
export type ProjectView={key:string;stateVersion:number;id:number;name:string;color:string|null;state:'active'|'archived';created_at:string;completed_at:string|null;completion_day:string|null;open_count:number;blocked_count:number;completed_count:number;unestimated_count:number;remaining_minutes:number;remaining_open_ended:number;next_task:string|null};
export function listProjects(db:Sqlite=sqlite):ProjectView[]{return db.prepare(`SELECT p.*,${projectCompletionDay('p')},${projectStateVersion('p')} AS stateVersion,
  (SELECT public_id FROM sync_records WHERE kind='projects' AND source_key=json_array(p.id) AND deleted=0) AS key,
  coalesce(sum(CASE WHEN t.state='open' THEN 1 ELSE 0 END),0) open_count,
  coalesce(sum(CASE WHEN t.state='open' AND EXISTS(SELECT 1 FROM dependencies d JOIN tasks pre ON pre.id=d.prerequisite_task_id WHERE d.task_id=t.id AND pre.state <> 'completed') THEN 1 ELSE 0 END),0) blocked_count,
  coalesce(sum(CASE WHEN t.state='completed' THEN 1 ELSE 0 END),0) completed_count,
  coalesce(sum(CASE WHEN t.state='open' AND t.duration_bucket IS NULL THEN 1 ELSE 0 END),0) unestimated_count,
  coalesce(sum(CASE WHEN t.state='open' THEN CASE t.duration_bucket WHEN '15m' THEN 15 WHEN '30m' THEN 30 WHEN '1h' THEN 60 WHEN '2h+' THEN 120 ELSE 0 END ELSE 0 END),0) remaining_minutes,
  coalesce(sum(CASE WHEN t.state='open' AND t.duration_bucket='2h+' THEN 1 ELSE 0 END),0) remaining_open_ended,
  (SELECT n.title FROM task_projects ntp JOIN tasks n ON n.id=ntp.task_id WHERE ntp.project_id=p.id AND n.state='open' AND NOT EXISTS(SELECT 1 FROM dependencies d JOIN tasks pre ON pre.id=d.prerequisite_task_id WHERE d.task_id=n.id AND pre.state <> 'completed') ORDER BY ${projectOrderSql('ntp','n')} LIMIT 1) next_task
  FROM projects p LEFT JOIN task_projects tp ON tp.project_id=p.id LEFT JOIN tasks t ON t.id=tp.task_id AND t.state<>'dropped' GROUP BY p.id ORDER BY p.name COLLATE NOCASE,p.id`).all() as ProjectView[];}
export function getProject(id:number,db:Sqlite=sqlite):ProjectView|undefined{return listProjects(db).find((project)=>project.id===id);}
export function createProject(name:string,db:Sqlite=sqlite):number{return db.transaction(()=>{const clean=checkedProjectName(name); const r=db.prepare(`INSERT INTO projects(name) VALUES(?)`).run(clean);const id=Number(r.lastInsertRowid);event(db,'project',id,'created',{name});return id;})();}
function projectForMutation(id:number,db:Sqlite,expected?:string){
  const project=db.prepare(`SELECT name,state,${projectStateVersion('p')} AS stateVersion FROM projects p WHERE p.id=?`)
    .get(id) as {name:string;state:string;stateVersion:number}|undefined;
  if(!project)throw new Error('Project not found');
  checkProjectCompletion(expected,project.stateVersion);
  return project;
}
export function setProjectCompleted(id:number,completed:boolean,db:Sqlite=sqlite,day=today(db),expected?:string){
  db.transaction(()=>{
    const project=projectForMutation(id,db,expected);
    if((project.state==='archived')===completed)return;
    db.prepare(`UPDATE projects SET state=?,completed_at=CASE WHEN ? THEN CURRENT_TIMESTAMP ELSE NULL END WHERE id=?`).run(completed?'archived':'active',Number(completed),id);
    event(db,'project',id,completed?'completed':'reopened',completed?{day}:{});
  })();
}
export class ProjectNameChanged extends Error {
  constructor(current:string){super(`The project was renamed to “${current}”. Reopen the editor to review it.`);}
}
export function renameProject(id:number,name:string,db:Sqlite=sqlite,baseName?:string){
  db.transaction(()=>{
    const project=projectForMutation(id,db);
    const clean=checkedProjectName(name);
    if(clean===project.name)return;
    if(baseName!==undefined && project.name!==baseName)throw new ProjectNameChanged(project.name);
    if(db.prepare(`SELECT 1 FROM projects WHERE id<>? AND name=? COLLATE NOCASE`).get(id,clean))throw new Error('Project name already exists');
    db.prepare(`UPDATE projects SET name=? WHERE id=?`).run(clean,id);
    event(db,'project',id,'renamed',{from:project.name,to:clean});
  })();
}
export function createProjectForTask(taskId:number,name:string,db:Sqlite=sqlite):number{return db.transaction(()=>{if(!getTask(taskId,db))throw new Error('Task not found');const id=createProject(name,db);addTaskProject(taskId,id,db);return id;})();}
export function deleteProject(id:number,db:Sqlite=sqlite,expected:{stateVersion?:string;baseName?:string}={}){db.transaction(()=>{const project=projectForMutation(id,db);checkProjectDeletion(expected,project);const labels=(db.prepare(`SELECT count(*) n FROM task_projects WHERE project_id=?`).get(id) as {n:number}).n;db.prepare(`DELETE FROM projects WHERE id=?`).run(id);event(db,'project',id,'deleted',{name:project.name,labelsRemoved:labels});})();}
export function getDependencies(taskId:number,db:Sqlite=sqlite){return { prerequisites:db.prepare(`SELECT d.*,t.title,t.state FROM dependencies d JOIN tasks t ON t.id=d.prerequisite_task_id WHERE d.task_id=?`).all(taskId),dependents:db.prepare(`SELECT d.*,t.title,t.state FROM dependencies d JOIN tasks t ON t.id=d.task_id WHERE d.prerequisite_task_id=?`).all(taskId)};}
export function addDependency(taskId:number,preId:number,db:Sqlite=sqlite,sourceMessageId?:number){db.transaction(()=>{
  if(!getTask(taskId,db)||!getTask(preId,db))throw new Error('Dependency task not found');
  if(taskId===preId)throw new Error('A task cannot depend on itself');
  const cycle=db.prepare(`WITH RECURSIVE reachable(id) AS (SELECT prerequisite_task_id FROM dependencies WHERE task_id=? UNION SELECT d.prerequisite_task_id FROM dependencies d JOIN reachable r ON d.task_id=r.id) SELECT 1 FROM reachable WHERE id=?`).get(preId,taskId);
  if(cycle)throw new Error('Dependency would create a cycle');
  if(db.prepare('SELECT 1 FROM dependencies WHERE task_id=? AND prerequisite_task_id=?').get(taskId,preId))throw new Error('This dependency already exists');
  db.prepare(`INSERT INTO dependencies(task_id,prerequisite_task_id,source_message_id) VALUES(?,?,?)`).run(taskId,preId,sourceMessageId??null);event(db,'dependency',taskId,'created',{preId,sourceMessageId});})();
}
export function replaceDependency(taskId:number,previousPreId:number,preId:number,db:Sqlite=sqlite){db.transaction(()=>{
  if(!db.prepare('SELECT 1 FROM dependencies WHERE task_id=? AND prerequisite_task_id=?').get(taskId,previousPreId))throw new Error('This dependency changed. Reopen the task and try again.');
  if(previousPreId===preId)return;
  removeDependency(taskId,previousPreId,db);addDependency(taskId,preId,db);
})();}
export function removeDependency(taskId:number,preId:number,db:Sqlite=sqlite){db.transaction(()=>{const r=db.prepare(`DELETE FROM dependencies WHERE task_id=? AND prerequisite_task_id=?`).run(taskId,preId);if(r.changes)event(db,'dependency',taskId,'removed',{preId});})();}
export function getMessages(db:Sqlite=sqlite){return db.prepare(`SELECT m.*,p.id proposal_id,p.kind,p.payload,p.status,p.rationale,p.result_type,p.result_id FROM messages m LEFT JOIN ai_proposals p ON p.message_id=m.id ORDER BY m.id`).all() as any[];}
export const proposalPayload=z.object({title:z.string().min(1).max(300),details:z.string().max(5000).default(''),projectId:z.number().int().positive().nullable().optional(),duration:z.enum(['15m','30m','1h','2h+']).nullable().optional(),dueAt:z.string().nullable().optional()});
export function recordMessage(content:string,db:Sqlite=sqlite){if(!content.trim())throw new Error('Message cannot be empty');const r=db.prepare(`INSERT INTO messages(role,content) VALUES('user',?)`).run(content.trim());return Number(r.lastInsertRowid);}
export function deleteMessage(id:number,db:Sqlite=sqlite){
  if(!Number.isSafeInteger(id)||id<=0)throw new Error('Invalid message');
  db.transaction(()=>{
    const result=db.prepare(`DELETE FROM messages WHERE id=?`).run(id);
    if(result.changes!==1)throw new Error('Message no longer exists. Refresh history.');
    event(db,'message',id,'deleted');
  })();
}
export function recordProposal(messageId:number,payload:unknown,metadata:{model?:string;rationale?:string}={},db:Sqlite=sqlite){const valid=proposalPayload.parse(payload);const r=db.prepare(`INSERT INTO ai_proposals(message_id,kind,payload,confidence,rationale,model,prompt_version) VALUES(?,'create_task',?,1,?,?,?)`).run(messageId,JSON.stringify(valid),metadata.rationale??null,metadata.model??null,'capture-v1');return Number(r.lastInsertRowid);}
export function messageForCapture(id:number,db:Sqlite=sqlite){
  if(!Number.isSafeInteger(id)||id<=0)throw new Error('Invalid message');
  const message=db.prepare(`SELECT id,content FROM messages WHERE id=? AND role='user'`).get(id) as {id:number;content:string}|undefined;
  if(!message)throw new Error('Message no longer exists. Refresh history.');
  if(db.prepare(`SELECT id FROM ai_proposals WHERE message_id=? LIMIT 1`).get(id))throw new Error('This message already has suggestions. Refresh history to review them.');
  return message;
}
export function saveCaptureProposals(id:number,proposals:unknown[],db:Sqlite=sqlite){
  return db.transaction(()=>{
    messageForCapture(id,db);
    for(const proposal of proposals)recordProposal(id,proposal,{rationale:'Extracted from source message'},db);
    return db.prepare(`SELECT m.*,p.id proposal_id,p.kind,p.payload,p.status,p.rationale,p.result_type,p.result_id FROM messages m LEFT JOIN ai_proposals p ON p.message_id=m.id WHERE m.id=? ORDER BY p.id`).all(id) as any[];
  })();
}
export function acceptProposal(id:number,db:Sqlite=sqlite,creatorId:number|null=null){return db.transaction(()=>{const p=db.prepare(`SELECT * FROM ai_proposals WHERE id=?`).get(id) as any;if(!p||p.status!=='pending')throw new Error('Proposal is no longer pending');const payload=proposalPayload.parse(JSON.parse(p.payload));const taskId=createTask({title:payload.title,details:payload.details,projectId:payload.projectId,duration:payload.duration,dueAt:payload.dueAt},db,creatorId);db.prepare(`UPDATE ai_proposals SET status='accepted',resolved_at=CURRENT_TIMESTAMP,result_type='task',result_id=? WHERE id=?`).run(taskId,id);event(db,'proposal',id,'accepted',{taskId,messageId:p.message_id});return taskId;})();}
export function rejectProposal(id:number,db:Sqlite=sqlite){db.transaction(()=>{const result=db.prepare(`UPDATE ai_proposals SET status='rejected',resolved_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending'`).run(id);if(result.changes!==1)throw new Error('Proposal is no longer pending');event(db,'proposal',id,'rejected');})();}
export function getSettings(db:Sqlite=sqlite):Record<string,string>{return {focus_layout:'equal',ai_timeout_seconds:String(DEFAULT_AI_TIMEOUT_SECONDS),...Object.fromEntries((db.prepare(`SELECT key,value FROM settings`).all() as {key:string;value:string}[]).map(x=>[x.key,x.value]))};}
export function normalizeAiUrl(value:string){
  let url:URL;try{url=new URL(value.trim());}catch{throw new Error('Enter a valid AI server URL, such as http://127.0.0.1:11434');}
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.search||url.hash)throw new Error('AI server URL must use HTTP or HTTPS without credentials, a query, or a fragment');
  return url.toString().replace(/\/+$/,'');
}
const supportedSettings=new Set(['focus_layout','ai_timeout_seconds','theme','timezone','current_priorities','model','ai_url','daily_capacity_minutes','deadline_buffer_days']);
function validatedSetting(k:string,v:string){
  if(!supportedSettings.has(k))throw new Error(`Unsupported setting: ${k}`);
  if(k==='timezone'){
    try{calendarDate(v);}catch{throw new Error('Choose a valid timezone, such as America/New_York, or local.');}
  }
  if(k==='theme'&&!['system','light','dark'].includes(v))throw new Error('Choose System, Light, or Dark');
  if(k==='focus_layout'&&!['equal','now'].includes(v))throw new Error('Choose Three priorities or Now & on deck');
  if(k==='ai_timeout_seconds'&&!validAiTimeout(v))throw new Error('AI request timeout must be a whole number from 5 to 600 seconds');
  if(k==='daily_capacity_minutes'||k==='deadline_buffer_days'){
    const max=k==='daily_capacity_minutes'?1440:365;
    if(!v.trim()||!Number.isInteger(Number(v))||Number(v)<0||Number(v)>max)throw new Error(`Invalid ${k}`);
  }
  return k==='ai_url'?normalizeAiUrl(v):v;
}
export function saveSettings(values:Record<string,string>,db:Sqlite=sqlite){
  const stmt=db.prepare(`INSERT INTO settings(key,value,updated_at) VALUES(?,?,CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=CURRENT_TIMESTAMP`);
  db.transaction(()=>{
    for(const [k,v] of Object.entries(values))stmt.run(k,validatedSetting(k,v));
    event(db,'settings',null,'updated',{keys:Object.keys(values)});
  })();
}
export const SNAPSHOT_TABLES=['profiles','projects','tasks','task_projects','task_placements','dependencies','messages','ai_proposals','events','settings','task_completions','task_schedules','task_day_hides','chores','chore_assignees','chore_occurrences'] as const;
export function exportData(db:Sqlite=sqlite){return db.transaction(()=>({version:4 as const,exportedAt:new Date().toISOString(),tables:Object.fromEntries(SNAPSHOT_TABLES.map(t=>[t,db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(t)?db.prepare(`SELECT * FROM ${t}`).all():[]]))}))();}
export function validateImportData(raw:unknown,db:Sqlite=sqlite){
  const envelope=z.object({version:z.literal(4),exportedAt:z.string().datetime(),tables:z.record(z.string(),z.array(z.record(z.string(),z.union([z.string(),z.number(),z.null()]))))}).strict().parse(raw);
  if(envelope.tables.task_projects?.some(row=>!Object.hasOwn(row,'position'))){
    const created=new Map((envelope.tables.tasks??[]).map(row=>[row.id,String(row.created_at)]));
    const counts=new Map<unknown,number>();
    const ordered=[...envelope.tables.task_projects].sort((a,b)=>(created.get(b.task_id)??'').localeCompare(created.get(a.task_id)??'')||Number(b.task_id)-Number(a.task_id));
    for(const row of ordered){const position=counts.get(row.project_id)??0;if(!Object.hasOwn(row,'position'))row.position=position;counts.set(row.project_id,position+1);}
  }
  for(const task of envelope.tables.tasks??[])if(!Object.hasOwn(task,'creator_id'))task.creator_id=null;
  for(const project of envelope.tables.projects??[])if(!Object.hasOwn(project,'completed_at'))project.completed_at=null;
  const choreTables=['chores','chore_assignees','chore_occurrences'];
  if(choreTables.every(table=>!Object.hasOwn(envelope.tables,table)))for(const table of choreTables)envelope.tables[table]=[];
  const given=Object.keys(envelope.tables).sort();const expected=[...SNAPSHOT_TABLES].sort();
  if(JSON.stringify(given)!==JSON.stringify(expected))throw new Error('Backup must contain exactly the supported tables');
  validateSnapshotRows(table=>envelope.tables[table],db);
  return envelope;
}
export type SnapshotEnvelope=ReturnType<typeof validateImportData>;
export type SnapshotRow=Record<string,string|number|null>;
export type SnapshotRows=(table:typeof SNAPSHOT_TABLES[number])=>Iterable<SnapshotRow>;

// Both staged formats use the same checks as in-process imports. Iterate a
// table at a time so large histories never become an array of JS objects.
export function validateSnapshotRows(rows:SnapshotRows,db:Sqlite){
  let hasProfile=false;
  const required=new Set(['theme','timezone','current_priorities','model','ai_url','daily_capacity_minutes','deadline_buffer_days']);
  for(const table of SNAPSHOT_TABLES){
    const columns=db.prepare(`PRAGMA table_info(${table})`).all() as {name:string;type:string;notnull:number;pk:number}[];
    for(const row of rows(table)){
      if(!row||Object.keys(row).length!==columns.length)throw new Error(`Invalid columns in ${table}`);
      for(const column of columns){
        if(!Object.hasOwn(row,column.name))throw new Error(`Invalid columns in ${table}`);
        const value=row[column.name];
        // SQLite accepts NULL for INTEGER PRIMARY KEY and silently generates
        // a different ID. In a Schedule that can point at a different Task.
        if(value===null){if(column.notnull || column.pk)throw new Error(`${table}.${column.name} cannot be null`);continue;}
        if(column.type==='INTEGER'&&!Number.isSafeInteger(value))throw new Error(`${table}.${column.name} must be an integer`);
        if(column.type==='REAL'&&!Number.isFinite(value))throw new Error(`${table}.${column.name} must be a number`);
        if(column.type==='TEXT'&&typeof value!=='string')throw new Error(`${table}.${column.name} must be text`);
      }
      if(table==='profiles')hasProfile=true;
      if(table==='settings'){
        validatedSetting(String(row.key),String(row.value));
        required.delete(String(row.key));
      }
      if(table==='tasks'){effortEstimate.parse(row.remaining_effort_minutes);leadEstimate.parse(row.lead_time_days);}
      if(table==='task_completions'&&!historyDates(String(row.day_date)))throw new Error('Invalid completion date');
      if(table==='task_schedules'&&!validDate(String(row.start_date)))throw new Error('Invalid schedule start date');
      if(table==='task_day_hides'&&!validDate(String(row.hide_date)))throw new Error('Invalid hidden date');
      if(table==='chores'){
        choreRuleSchema.parse(JSON.parse(String(row.rule)));
        if(row.generated_through!==null&&!validDate(String(row.generated_through)))throw new Error('Invalid chore generation date');
      }
      if(table==='chore_occurrences'&&(!validDate(String(row.due_date))||!validDate(String(row.last_due_date))||String(row.due_date)>String(row.last_due_date)))throw new Error('Invalid chore due dates');
    }
  }
  if(!hasProfile)throw new Error('Backup must contain at least one profile');
  if(required.size)throw new Error(`Backup is missing required settings: ${[...required].join(', ')}`);
}
export function importData(raw:unknown,db:Sqlite=sqlite){
  const {tables}=validateImportData(raw,db);
  replaceValidatedRows(table=>tables[table],db);
}
export function replaceValidatedRows(rows:SnapshotRows,db:Sqlite){
  db.transaction(()=>{
    db.pragma('defer_foreign_keys = ON');
    for(const table of [...SNAPSHOT_TABLES].reverse())db.prepare(`DELETE FROM ${table}`).run();
    resetSync(db);
    for(const table of SNAPSHOT_TABLES){
      const keys=(db.prepare(`PRAGMA table_info(${table})`).all() as {name:string}[]).map(c=>c.name);
      const insert=db.prepare(`INSERT INTO ${table}(${keys.join(',')}) VALUES(${keys.map(()=>'?').join(',')})`);
      for(const row of rows(table))insert.run(...keys.map(k=>row[k]));
    }
    db.prepare('INSERT OR IGNORE INTO task_projects(task_id,project_id) SELECT id,project_id FROM tasks WHERE project_id IS NOT NULL').run();
    db.prepare('UPDATE tasks SET project_id=NULL WHERE project_id IS NOT NULL').run();
    event(db,'import',null,'restored',{version:4});
  })();
}
export function eventsFor(taskId:number,db:Sqlite=sqlite){return db.prepare(`SELECT * FROM events WHERE entity_type='task' AND entity_id=? ORDER BY id DESC LIMIT 20`).all(taskId);}
export function getDueOutsidePlan(date=today(),db:Sqlite=sqlite,profileId=fallbackProfileId(db),calendarDate=date):TaskView[]{
  const plannedIds=getNow(date,db,profileId).map(task=>task.id);
  return withQueueOwners(taskViews(db.prepare(`${taskSelect} WHERE t.state='open' AND t.due_at IS NOT NULL AND t.due_at<>'' AND t.due_at<?
    AND t.id NOT IN (SELECT value FROM json_each(?)) ORDER BY t.due_at,t.id`).all(shiftDate(calendarDate,1),JSON.stringify(plannedIds)) as TaskRow[]),profileId,date,db);
}
export function getStartWarnings(date=today(),db:Sqlite=sqlite,profileId=fallbackProfileId(db),calendarDate=date){
  const settings=getSettings(db);
  const tasks=db.prepare(`SELECT id,title,state,due_at,duration_bucket,remaining_effort_minutes,lead_time_days FROM tasks`).all() as DeadlineTask[];
  const edges=db.prepare('SELECT task_id,prerequisite_task_id FROM dependencies').all() as DeadlineEdge[];
  const plannedIds=new Set(getNow(date,db,profileId).map(task=>task.id));
  const capacity=Number(settings.daily_capacity_minutes??480);const buffer=Number(settings.deadline_buffer_days??2);
  const owners=new Planning(db).otherQueueOwners(profileId,date);
  return forecastDeadlines(tasks,edges,calendarDate,Number.isFinite(capacity)?Math.max(0,capacity):0,Number.isInteger(buffer)&&buffer>=0&&buffer<=365?buffer:2).map(warning=>({...warning,planned:plannedIds.has(warning.taskId),otherQueueOwner:owners.get(warning.taskId)}));
}
export function buildSanityContext(date=today(),db:Sqlite=sqlite,profileId=fallbackProfileId(db),calendarDate=date){
  const settings=getSettings(db);const plan=getNow(date,db,profileId);const dueOutsidePlan=getDueOutsidePlan(date,db,profileId,calendarDate);
  const startWarnings=getStartWarnings(date,db,profileId,calendarDate);
  const taskIds=[...new Set([...plan,...dueOutsidePlan].map(task=>task.id).concat(startWarnings.map(warning=>warning.taskId)))];
  const facts=({id,title,state,due_at,duration_bucket,remaining_effort_minutes,lead_time_days,blocked,section}:TaskView)=>({id,title,state,dueAt:due_at,duration:duration_bucket,remainingEffortMinutes:remaining_effort_minutes,leadTimeDays:lead_time_days,blocked:Boolean(blocked),section:section??null});
  return {date,calendarDate,profileId,currentPriorities:settings.current_priorities??'',dailyCapacityMinutes:Number(settings.daily_capacity_minutes??480),startWarnings,tasks:plan.map(facts),dueOutsidePlan:dueOutsidePlan.map(facts),...prerequisiteContext(db,taskIds)};
}
export function applySanityChoice(taskId:number,choice:'Keep'|'Move'|'Add'|'Start',date=today(),db:Sqlite=sqlite,profileId=fallbackProfileId(db),calendarDate=date){
  if(!Number.isInteger(taskId)||taskId<=0)throw new Error('Concern must reference a task');
  if(!['Keep','Move','Add','Start'].includes(choice))throw new Error('Unsupported sanity choice');
  db.transaction(()=>{
    const task=getTask(taskId,db);if(!task)throw new Error('Task not found');
    if(task.state==='completed'||task.state==='dropped')throw new Error('Task is no longer active');
    const planned=getNow(date,db,profileId).some(task=>task.id===taskId);
    if(choice==='Add'||choice==='Start'){
      if(planned)throw new Error('Task is already in Now');
      if(choice==='Add'&&(!task.due_at||task.due_at>=shiftDate(calendarDate,1)))throw new Error('Task is no longer due');
      if(choice==='Start'&&!getStartWarnings(date,db,profileId,calendarDate).some(warning=>warning.taskId===taskId))throw new Error('Task no longer needs an early start');
      addToPlan(taskId,date,'also',db,profileId);
    }else{
      if(!planned)throw new Error('Task is no longer in Now');
      if(choice==='Move')removeFromPlan(taskId,date,db,profileId);
    }
    event(db,'plan',taskId,'sanity_choice',{profileId,date,choice});
  })();
}
export function deterministicWarnings(date=today(),db:Sqlite=sqlite,profileId=fallbackProfileId(db),calendarDate=date){
  return nowWarnings(getNow(date,db,profileId),calendarDate,Number(getSettings(db).daily_capacity_minutes??480)).warnings;
}
export function editProposal(id:number,payload:unknown,db:Sqlite=sqlite){
  const valid=proposalPayload.parse(payload);
  db.transaction(()=>{
    const stored=db.prepare("SELECT payload FROM ai_proposals WHERE id=? AND kind='create_task' AND status='pending'").pluck().get(id);
    if(typeof stored!=='string')throw new Error('Proposal is no longer editable');
    // The standalone editor only shows title and notes. Preserve estimates,
    // due date and Project, and expire approvals of the previous preview.
    const before=proposalPayload.parse(JSON.parse(stored));
    const next={...before,...valid};
    if(JSON.stringify(before)===JSON.stringify(next))return;
    db.prepare('UPDATE ai_proposals SET payload=? WHERE id=?').run(JSON.stringify({...next,reviewToken:crypto.randomUUID()}),id);
    event(db,'proposal',id,'edited');
  }).immediate();
}

export function getMessagePage(before?:number,db:Sqlite=sqlite){
  const limit=30;
  const ids=db.prepare(`SELECT id FROM messages WHERE id < ? ORDER BY id DESC LIMIT ?`).all(before??Number.MAX_SAFE_INTEGER,limit+1) as {id:number}[];
  const page=ids.slice(0,limit);if(!page.length)return {messages:[],nextCursor:null};
  const messages=db.prepare(`SELECT m.*,p.id proposal_id,p.kind,p.payload,p.status,p.rationale,p.result_type,p.result_id FROM messages m LEFT JOIN ai_proposals p ON p.message_id=m.id WHERE m.id IN (${page.map(()=>'?').join(',')}) ORDER BY m.id,p.id`).all(...page.map(row=>row.id)) as any[];
  return {messages,nextCursor:ids.length>limit?page[page.length-1].id:null};
}
