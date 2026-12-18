import { completionRecipients, registrationInstant } from '../domain/completion';
import type Database from 'better-sqlite3';
import {calendarDate, validDate} from '$lib/calendar';
import {assertFocusCapacity, transitionTask, type TaskState} from '$lib/domain/rules';

import { changeVisibility, historicalDismissal, moveBacklog, moveNow, nowDestination, nowPlacements, type MoveAnchor, queueBlock, queueSchedule, reconcilePlacements, visible,
  type PlacementInput, type PlacementRow, type Section, type Visibility } from '$lib/domain/placements';

type Db = Database.Database;
export type Placement = {taskId:number; queued:boolean; section:Section; position:number};

export function currentDate(db:Db,instant=new Date()):string {
  const zone=(db.prepare("SELECT value FROM settings WHERE key='timezone'").get() as {value:string}|undefined)?.value??'local';
  try{return calendarDate(zone,instant);}catch{return calendarDate('local',instant);}
}

/** Owns Schedule, personal placement, daily visibility, and Completion as one transaction boundary.
 * Callers never need to read a view before issuing a command. Dates are explicit for deterministic
 * tests; request adapters reject stale page dates before calling the module.
 */
export class Planning {
  constructor(private db:Db) {}

  private date(date=currentDate(this.db)) {
    if(!validDate(date))throw new Error('Choose a valid date.');
    return date;
  }
  private profile(id:number) {
    if(!Number.isSafeInteger(id)||!this.db.prepare('SELECT 1 FROM profiles WHERE id=?').get(id))throw new Error('Profile not found.');
  }
  private task(id:number,open=false) {
    const task=this.db.prepare(`SELECT t.id,t.state,s.start_date,s.assignee_id FROM tasks t LEFT JOIN task_schedules s ON s.task_id=t.id WHERE t.id=?`).get(id) as {id:number;state:TaskState;start_date:string|null;assignee_id:number|null}|undefined;
    if(!task)throw new Error('Task not found.');
    if(open&&task.state!=='open')throw new Error('This task is no longer available. Refresh and try again.');
    return task;
  }
  private event(entity:'task'|'plan',id:number,name:string,data:unknown={}) {
    this.db.prepare('INSERT INTO events(entity_type,entity_id,event_type,data) VALUES(?,?,?,?)').run(entity,id,name,JSON.stringify(data));
  }
  private profiles() {return (this.db.prepare('SELECT id FROM profiles ORDER BY id').all() as {id:number}[]).map(p=>p.id);}
  // A delayed Queue up must not silently share another Profile’s visible Task.
  private assertQueueAvailable(actor:number,task:ReturnType<Planning['task']>,day:string) {
    const hidden=task.assignee_id!==null && !!this.db.prepare(
      'SELECT 1 FROM task_day_hides WHERE profile_id=? AND task_id=? AND hide_date=?'
    ).get(task.assignee_id,task.id,day);
    const blocked=queueBlock({...task,hidden},actor,day,true);
    if(blocked)throw Error(blocked);
  }
  /** Only personal, currently visible schedules have an exclusive queue owner.
   * Read the schedule and daily dismissal directly, even before that profile opens Now. */
  otherQueueOwners(profileId:number,date=this.date()) {
    const rows=this.db.prepare(`SELECT s.task_id,p.name,t.state,s.start_date,s.assignee_id,
      EXISTS(SELECT 1 FROM task_day_hides h WHERE h.task_id=t.id AND h.profile_id=s.assignee_id AND h.hide_date=?) hidden
      FROM task_schedules s JOIN tasks t ON t.id=s.task_id JOIN profiles p ON p.id=s.assignee_id
      WHERE s.assignee_id<>?`).all(date,profileId) as (Visibility & {task_id:number; name:string; assignee_id:number})[];
    return new Map(rows.filter(r=>visible(r,r.assignee_id,date)).map(row=>[row.task_id,row.name]));
  }

  private rows(profileId:number,date:string) {
    return this.db.prepare(`SELECT t.id task_id,t.created_at,t.state,s.start_date,s.assignee_id,
      p.position,p.focus_position,p.queued,
      EXISTS(SELECT 1 FROM task_day_hides h WHERE h.task_id=t.id AND h.profile_id=? AND h.hide_date=?) hidden
      FROM tasks t LEFT JOIN task_placements p ON p.task_id=t.id AND p.profile_id=?
      LEFT JOIN task_schedules s ON s.task_id=t.id`).all(profileId,date,profileId) as PlacementInput[];
  }
  private persist(profileId:number,changes:PlacementRow[],moved?:number){
    if(!changes.length)return;
    // Publish the explicit move even if renumbering reused its old slot.
    const write=this.db.prepare(`INSERT INTO task_placements(profile_id,task_id,position,focus_position,queued)
      VALUES(?,?,?,?,?) ON CONFLICT(profile_id,task_id) DO UPDATE SET
      position=excluded.position,focus_position=excluded.focus_position,queued=excluded.queued
      WHERE task_id=? OR position<>excluded.position OR focus_position IS NOT excluded.focus_position OR queued<>excluded.queued`);
    for(const row of changes)write.run(profileId,row.task_id,row.position,row.focus_position,row.queued,moved??null);
  }
  // Conflict checks can refer to an earlier day. Never persist that historical order.
  preview(profileId:number,date:string) {
    return reconcilePlacements(this.rows(profileId,date),profileId,date).backlog;
  }
  private reconcile(profileId:number,date:string) {
    this.profile(profileId);
    const {backlog,changes}=reconcilePlacements(this.rows(profileId,date),profileId,date);
    this.persist(profileId,changes);
    return backlog;
  }
  private all(date:string,actor?:number){
    let personal:PlacementRow[]=[];
    for(const profileId of this.profiles()){
      const rows=this.reconcile(profileId,date);
      if(profileId===actor)personal=rows;
    }
    return personal;
  }

  view(profileId:number,date?:string):{backlog:Placement[];now:Placement[]} {
    return this.db.transaction(()=>{
      const rows=this.reconcile(profileId,this.date(date));
      const backlog=rows.map(r=>({taskId:r.task_id,queued:Boolean(r.queued),section:r.focus_position===null?'also' as const:'focus' as const,position:r.position}));
      return {backlog,now:nowPlacements(rows)};
    })();
  }

  schedule(taskId:number,schedule:{startDate:string;assigneeId:number|null}|null,assignmentDay?:string) {
    this.db.transaction(()=>{
      const task=this.task(taskId,schedule!==null);
      if(schedule){this.date(schedule.startDate);if(schedule.assigneeId!==null)this.profile(schedule.assigneeId);}
      const changed=schedule?task.start_date!==schedule.startDate||task.assignee_id!==schedule.assigneeId:!!task.start_date;
      if(!changed&&!assignmentDay)return;
      const date=this.date();
      changeVisibility(this.date(assignmentDay??date),date,d=>this.all(d),day=>{
        if(changed){
          if(schedule)this.db.prepare(`INSERT INTO task_schedules(task_id,start_date,assignee_id) VALUES(?,?,?)
            ON CONFLICT(task_id) DO UPDATE SET start_date=excluded.start_date,assignee_id=excluded.assignee_id`).run(taskId,schedule.startDate,schedule.assigneeId);
          else this.db.prepare('DELETE FROM task_schedules WHERE task_id=?').run(taskId);
          this.event('task',taskId,schedule?'scheduled':'unscheduled',schedule??{});
        }
        // Explicit assignment restores visibility even for an unchanged Schedule.
        this.db.prepare('DELETE FROM task_day_hides WHERE task_id=? AND hide_date=?').run(taskId,day);
      });
    })();
  }

  assign(taskId:number,assigneeId:number|null|'none',startDate?:string,day=this.date()) {
    this.db.transaction(()=>{
      const task=this.task(taskId,assigneeId!=='none');
      this.schedule(taskId,assigneeId==='none'?null:{startDate:startDate??task.start_date??day,assigneeId},day);
    })();
  }

  queue(profileId:number,taskId:number,options:{date?:string;placementDate?:string;section?:Section}={}) {
    this.db.transaction(()=>{
      const date=this.date(options.date), planDay=this.date(options.placementDate??date);
      const task=this.task(taskId,true);
      this.profile(profileId);
      this.assertQueueAvailable(profileId,task,date);
      if(options.section!==undefined&&!['focus','also'].includes(options.section))throw new Error('Choose a valid section.');
      const {before,after:rows}=changeVisibility(date,planDay,d=>this.all(d,profileId),day=>{
        const {start_date:startDate,assignee_id:assigneeId}=queueSchedule(task.start_date,task.assignee_id,profileId,day);
        if(startDate!==task.start_date||assigneeId!==task.assignee_id){
          this.db.prepare(`INSERT INTO task_schedules(task_id,start_date,assignee_id) VALUES(?,?,?)
            ON CONFLICT(task_id) DO UPDATE SET start_date=excluded.start_date,assignee_id=excluded.assignee_id`).run(taskId,startDate,assigneeId);
          this.event('task',taskId,'scheduled',{startDate,assigneeId});
        }
        this.db.prepare('DELETE FROM task_day_hides WHERE task_id=? AND profile_id=? AND hide_date=?').run(taskId,profileId,day);
      });
      const row=rows.find(r=>r.task_id===taskId)!;
      if(options.section==='focus'&&row.focus_position===null){
        const focus=rows.filter(r=>r.queued&&r.focus_position!==null);assertFocusCapacity(focus.length);
        const position=Math.max(-1,...focus.map(r=>r.focus_position!))+1;
        this.db.prepare('UPDATE task_placements SET focus_position=? WHERE profile_id=? AND task_id=?').run(position,profileId,taskId);
      }else if(options.section==='also'&&row.focus_position!==null){
        this.db.prepare('UPDATE task_placements SET focus_position=NULL WHERE profile_id=? AND task_id=?').run(profileId,taskId);
      }
      if(!before.find(r=>r.task_id===taskId)!.queued||options.section!==undefined)this.event('plan',taskId,'planned',{profileId,date,section:options.section??(row.focus_position===null?'also':'focus')});
    })();
  }

  hide(profileId:number,taskId:number,date?:string,placementDate?:string) {
    this.db.transaction(()=>{
      const day=this.date(date),task=this.task(taskId,placementDate===undefined);
      this.profile(profileId);
      const historical=historicalDismissal(day,this.date(placementDate??day),task.state);
      if(!historical)this.reconcile(profileId,day);
      this.db.prepare('INSERT OR IGNORE INTO task_day_hides(task_id,profile_id,hide_date) VALUES(?,?,?)').run(taskId,profileId,day);
      this.event('plan',taskId,'hidden',{profileId,date:day});
      if(historical){
        // A peer's completion can arrive first. The actor always receives
        // history, even if that same person had dismissed the task earlier.
        if(task.state==='completed')this.db.prepare(`DELETE FROM task_completions
          WHERE task_id=? AND profile_id=? AND day_date=? AND profile_id<>(
            SELECT json_extract(CASE WHEN json_valid(data) THEN data END,'$.profileId')
            FROM events WHERE entity_type='task' AND entity_id=? AND event_type='state_changed'
            ORDER BY id DESC LIMIT 1)`).run(taskId,profileId,day,taskId);
        return;
      }
      // Reconciliation puts the dismissal ahead of every unqueued slot,
      // including positions held by completed Tasks that might reopen.
      this.reconcile(profileId,day);
    })();
  }

  moveBacklog(profileId:number,taskId:number,anchorId:number,edge:'before'|'after',group:'queued'|'unqueued',date?:string) {
    this.db.transaction(()=>{
      const day=this.date(date);
      const changes=moveBacklog(this.reconcile(profileId,day),taskId,anchorId,edge,group);
      if(!changes.length)return;
      this.persist(profileId,changes,taskId);
      this.event('plan',taskId,'backlog_moved',{profileId,date:day,anchorId,edge,group});
    })();
  }

  moveNow(profileId:number,taskId:number,section:Section,target:number|MoveAnchor,date?:string) {
    this.db.transaction(()=>{
      const day=this.date(date);
      const rows=this.reconcile(profileId,day);
      const destination=typeof target==='number' ? {position:target,blocked:undefined} : nowDestination(rows,taskId,section,target.anchorId,target.edge);
      if(destination.blocked)throw Error(destination.blocked);
      const {changes,at}=moveNow(rows,taskId,section,destination.position);
      if(!changes.length)return;
      this.persist(profileId,changes,taskId);
      this.event('plan',taskId,'moved',{profileId,date:day,section,position:at});
    })();
  }

  reorderNow(profileId:number,taskId:number,direction:'up'|'down',date?:string) {
    this.db.transaction(()=>{
      if(!['up','down'].includes(direction))throw new Error('Invalid direction');
      const day=this.date(date);const view=this.view(profileId,day);const task=view.now.find(t=>t.taskId===taskId);
      if(!task)throw new Error('Task is not queued up.');
      this.moveNow(profileId,taskId,task.section,task.position+(direction==='up'?-1:1),day);
    })();
  }

  private recipients(taskId:number, actor:number, day:string, profilesSeen?:string[]|null) {
    const profiles=this.db.prepare(`SELECT p.id,p.created_at,r.public_id AS key FROM profiles p
      LEFT JOIN sync_records r ON r.kind='profiles' AND r.source_key=json_array(p.id) AND r.deleted=0`)
      .all() as {id:number; created_at:string; key:string}[];
    return completionRecipients(profiles,actor,day,profilesSeen===undefined?'live':profilesSeen??undefined,
      p=>currentDate(this.db,registrationInstant(p.created_at)),
      id=>this.rows(id,day).some(r=>r.task_id===taskId&&visible(r,id,day)));
  }

  setState(taskId:number,to:TaskState,actorId:number,date?:string,placementDate=date,profilesSeen?:string[]|null) {
    this.db.transaction(()=>{
      if(to==='dropped')throw new Error('This state is legacy-only');
      this.profile(actorId);const task=this.task(taskId);if(task.state===to)return;
      // A delayed completion belongs in the original day's history. Replaying
      // that day's placement transitions would reshuffle today's priorities.
      transitionTask(task.state,to);
      changeVisibility(this.date(date),this.date(placementDate),d=>this.all(d),day=>{
        const recipients=to==='completed'?this.recipients(taskId,actorId,day,profilesSeen):[];
        this.db.prepare(`UPDATE tasks SET state=?,completed_at=CASE WHEN ?='completed' THEN CURRENT_TIMESTAMP ELSE NULL END,updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(to,to,taskId);
        this.db.prepare('DELETE FROM task_completions WHERE task_id=?').run(taskId);
        for(const id of recipients)this.db.prepare('INSERT INTO task_completions(profile_id,day_date,task_id) VALUES(?,?,?)').run(id,day,taskId);
      });
      this.event('task',taskId,'state_changed',{from:task.state,to,profileId:actorId});
    })();
  }
}
