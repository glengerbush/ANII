import type Database from 'better-sqlite3';
import { z } from 'zod';
import { database } from './db';
import { currentDate } from './planning';
import { validDate } from '$lib/calendar';
import { priorChoreCoverage, accrueChore, choreOwner, choreThrough, choreTurn, choreInput, choreRuleSchema, checkedChoreDates, choreBoundary, removeChoreParticipant, nextChoreDate, type ChoreDefinition, type ChoreOccurrence, type ChoreRule } from '$lib/domain/chores';

type Input=z.infer<typeof choreInput>;
type Row={id:number;title:string;notes:string;rule:string;active:number;revision:number;generated_through:string|null;next_assignee:number};
const occurrenceSelect=`SELECT o.*,c.title,c.notes,p.name assignee_name,done.name completed_by_name FROM chore_occurrences o JOIN chores c ON c.id=o.chore_id LEFT JOIN profiles p ON p.id=o.assignee_id LEFT JOIN profiles done ON done.id=o.completed_by`;

/** Owns recurrence materialization, accrued counts and completion-based rotation. */
export class Chores {
  constructor(private db:Database.Database=database.sqlite){}
  private row(id:number):Row {
    const row=this.db.prepare('SELECT * FROM chores WHERE id=?').get(id) as Row|undefined;
    if(!row)throw new Error('This chore no longer exists. Refresh and try again.');return row;
  }
  private profile(id:number){if(!Number.isSafeInteger(id)||!this.db.prepare('SELECT 1 FROM profiles WHERE id=?').get(id))throw new Error('Choose an existing person.');}
  assignees(id:number):number[]{return (this.db.prepare('SELECT profile_id FROM chore_assignees WHERE chore_id=? ORDER BY position').all(id) as {profile_id:number}[]).map(r=>r.profile_id);}
  // Must run before the cascading deletion removes the old rotation order.
  removeProfile(profile:number){
    const rows=this.db.prepare(`SELECT c.* FROM chores c JOIN chore_assignees a ON c.id=a.chore_id
      WHERE a.profile_id=?`).all(profile) as Row[];
    for(const row of rows){
      const next=removeChoreParticipant(this.assignees(row.id),row.next_assignee,profile,!!this.outstanding(row.id));
      this.db.prepare('UPDATE chores SET next_assignee=?,revision=revision+1 WHERE id=?').run(next,row.id);
    }
    this.db.prepare('UPDATE chore_occurrences SET assignee_id=NULL,revision=revision+1 WHERE assignee_id=?').run(profile);
  }
  private checkRevision(actual:number,expected:number){if(!Number.isSafeInteger(expected)||actual!==expected)throw new Error('This chore changed. Refresh before trying again.');}
  private input(value:unknown):Input {const input=choreInput.parse(value);input.assigneeIds.forEach(id=>this.profile(id));return input;}
  private setAssignees(id:number,ids:number[]){
    this.db.prepare('DELETE FROM chore_assignees WHERE chore_id=?').run(id);
    const insert=this.db.prepare('INSERT INTO chore_assignees(chore_id,profile_id,position) VALUES(?,?,?)');ids.forEach((person,index)=>insert.run(id,person,index));
  }
  private log(id:number,type:string,data:unknown){this.db.prepare("INSERT INTO events(entity_type,entity_id,event_type,data) VALUES('chore',?,?,?)").run(id,type,JSON.stringify(data));}
  private date(date:string){if(!validDate(date))throw new Error('Choose a valid date.');}
  private materializeRow(row:Row,date:string){
    const span=accrueChore(row.active,row.generated_through,row.rule,date);
    if(!span)return;
    if(span.count){
      const open=this.db.prepare('SELECT id FROM chore_occurrences WHERE chore_id=? AND completed_at IS NULL').get(row.id) as {id:number}|undefined;
      if(open)this.db.prepare('UPDATE chore_occurrences SET occurrence_count=occurrence_count+?,last_due_date=?,revision=revision+1 WHERE id=?').run(span.count,span.last,open.id);
      else{
        const person=choreOwner(this.assignees(row.id),row.next_assignee);
        this.db.prepare('INSERT INTO chore_occurrences(chore_id,due_date,last_due_date,occurrence_count,assignee_id) VALUES(?,?,?,?,?)').run(row.id,span.first,span.last,span.count,person);
      }
    }
    this.db.prepare('UPDATE chores SET generated_through=? WHERE id=?').run(span.through,row.id);
  }
  outstanding(id:number){
    return this.db.prepare('SELECT * FROM chore_occurrences WHERE chore_id=? AND completed_at IS NULL').get(id) as ChoreOccurrence|undefined;
  }
  // Called inside the command savepoint. Any failed comparison rolls back
  // both the temporary coverage adjustment and the definition change.
  prepareDefinition(id:number,turnVersion:number,date:string,before:Parameters<typeof priorChoreCoverage>[3]){
    const row=this.row(id);
    if(!row.generated_through||row.generated_through<=date){
      this.materializeRow(row,date);return;
    }
    const open=this.outstanding(id);
    const rewind=priorChoreCoverage({...row,turnVersion},open,date,before,choreOwner(this.assignees(id),row.next_assignee));
    if(!rewind)return;
    if(rewind.trim && open){
      if(rewind.prior)this.db.prepare('UPDATE chore_occurrences SET occurrence_count=?,last_due_date=?,revision=revision+1 WHERE id=?').run(rewind.prior.count,rewind.prior.last,open.id);
      else this.db.prepare('DELETE FROM chore_occurrences WHERE id=?').run(open.id);
    }
    this.db.prepare('UPDATE chores SET generated_through=? WHERE id=?').run(date,id);
  }
  materializeThrough(id:number,date:string){
    this.date(date);this.materializeRow(this.row(id),date);
  }
  private materialize(date:string){this.date(date);for(const row of this.db.prepare('SELECT * FROM chores WHERE active=1').all() as Row[])this.materializeRow(row,date);}
  create(value:unknown,date=currentDate(this.db)):number {return this.db.transaction(()=>{
    this.date(date);const input=this.input(value);
    const result=this.db.prepare('INSERT INTO chores(title,notes,rule) VALUES(?,?,?)').run(input.title,input.notes,JSON.stringify(input.rule));
    const id=Number(result.lastInsertRowid);this.setAssignees(id,input.assigneeIds);this.materializeRow(this.row(id),date);this.log(id,'created',input);return id;
  }).immediate();}
  edit(target:number|string,revision:number,value:unknown,date=currentDate(this.db)){return this.db.transaction(()=>{
    // The public key survives first sync. Resolve it inside the same transaction as the revision check.
    const id=typeof target==='number'?target:this.db.prepare(
      "SELECT json_extract(source_key,'$[0]') FROM sync_records WHERE kind='chores' AND public_id=? AND deleted=0"
    ).pluck().get(target);
    if(typeof id!=='number')throw Error('This chore is no longer available.');
    this.date(date);const row=this.row(id);this.checkRevision(row.revision,revision);const input=this.input(value);
    this.materializeRow(row,date);
    this.db.prepare('UPDATE chores SET title=?,notes=?,rule=?,generated_through=?,revision=revision+1 WHERE id=?').run(input.title,input.notes,JSON.stringify(input.rule),choreThrough(row.generated_through,date),id);
    this.setAssignees(id,input.assigneeIds);this.log(id,'updated',{...input,boundary:choreBoundary(date,this.outstanding(id))});
  }).immediate();}
  setActive(id:number,revision:number,active:boolean,date=currentDate(this.db)){return this.db.transaction(()=>{
    this.date(date);const row=this.row(id);this.checkRevision(row.revision,revision);if(Boolean(row.active)===active)return;this.materializeRow(row,date);
    const through=choreThrough(row.generated_through,date,active);
    this.db.prepare('UPDATE chores SET active=?,generated_through=?,revision=revision+1 WHERE id=?').run(Number(active),through,id);
    this.materializeRow(this.row(id),date);this.log(id,active?'resumed':'paused',{boundary:choreBoundary(date,this.outstanding(id))});
  }).immediate();}
  due(profileId:number|null,date=currentDate(this.db)):ChoreOccurrence[]{return this.db.transaction(()=>{
    if(profileId!==null)this.profile(profileId);this.materialize(date);
    return this.db.prepare(`${occurrenceSelect} WHERE o.completed_at IS NULL AND o.due_date<=? ${profileId===null?'':'AND (o.assignee_id=? OR o.assignee_id IS NULL)'} ORDER BY o.due_date,c.title COLLATE NOCASE,o.id`).all(date,...(profileId===null?[]:[profileId])) as ChoreOccurrence[];
  }).immediate();}
  view(date=currentDate(this.db)) {return this.db.transaction(()=>{
    const dueChores=this.due(null,date);
    const chores=(this.db.prepare(`SELECT c.*,r.public_id AS key FROM chores c
      JOIN sync_records r ON r.kind='chores' AND r.source_key=json_array(c.id) AND r.deleted=0
      ORDER BY c.active DESC,c.title COLLATE NOCASE,c.id`).all() as (Row & {key:string})[]).map(row=>{
      const rule=choreRuleSchema.parse(JSON.parse(row.rule));
      return {id:row.id,key:row.key,title:row.title,notes:row.notes,rule,active:Boolean(row.active),revision:row.revision,assigneeIds:this.assignees(row.id),nextDate:row.active?nextChoreDate(rule,date):null} satisfies ChoreDefinition;
    });
    const completedChores=this.db.prepare(`${occurrenceSelect} WHERE o.completed_at IS NOT NULL ORDER BY o.completed_at DESC,o.id DESC LIMIT 100`).all() as ChoreOccurrence[];
    return {chores,dueChores,completedChores,date};
  }).immediate();}
  private occurrence(id:number,revision:number,date:string):ChoreOccurrence {
    const chore=this.db.prepare('SELECT chore_id FROM chore_occurrences WHERE id=?').pluck().get(id);
    if(typeof chore==='number')this.materializeThrough(chore,date);
    const occurrence=this.db.prepare(`${occurrenceSelect} WHERE o.id=?`).get(id) as ChoreOccurrence|undefined;
    if(!occurrence)throw new Error('This occurrence no longer exists. Refresh and try again.');
    this.checkRevision(occurrence.revision,revision);return occurrence;
  }
  // Compare the turn separately from materialization. Reads can accrue days
  // without changing turns, while a check followed by undo leaves the count intact.
  replayCheck(id:number,revision:number,actor:number,date:string,on:boolean,before:Record<string,unknown>,current:Record<string,unknown>,boundary?:string|null){
    return this.db.transaction(()=>{
      const open=this.occurrence(id,revision,date);
      const chore=this.row(open.chore_id);
      const check=checkedChoreDates({...chore,boundary},open.due_date,date,on,before,current);
      if(!check)return;
      if(!check.split)return this.complete(id,revision,on,actor,date);
      this.db.prepare('UPDATE chore_occurrences SET last_due_date=?,occurrence_count=? WHERE id=?')
        .run(check.through,check.count,id);
      this.complete(id,revision,true,actor,date);
      this.db.prepare('UPDATE chores SET generated_through=? WHERE id=?').run(date,chore.id);
      this.materializeRow(this.row(chore.id),chore.generated_through!);
    }).immediate();
  }
  complete(id:number,revision:number,completed:boolean,actor:number,date=currentDate(this.db)){return this.db.transaction(()=>{
    this.profile(actor);const occurrence=this.occurrence(id,revision,date);
    if(Boolean(occurrence.completed_at)===completed)return;
    const newer=!completed && !!this.db.prepare('SELECT 1 FROM chore_occurrences WHERE chore_id=? AND due_date>?').get(occurrence.chore_id,occurrence.due_date);
    const turn=choreTurn(this.row(occurrence.chore_id).next_assignee,completed,newer,this.assignees(occurrence.chore_id).length);
    this.db.prepare('UPDATE chore_occurrences SET completed_at=CASE WHEN ? THEN CURRENT_TIMESTAMP END,completed_by=?,revision=revision+1 WHERE id=?').run(Number(completed),completed?actor:null,id);
    this.db.prepare('UPDATE chores SET next_assignee=? WHERE id=?').run(turn,occurrence.chore_id);
    this.log(occurrence.chore_id,completed?'completed':'reopened',{occurrenceId:id,count:occurrence.occurrence_count,actor});
  }).immediate();}
  assign(id:number,revision:number,assignee:number|null,actor:number,date=currentDate(this.db)){return this.db.transaction(()=>{
    this.profile(actor);if(assignee!==null)this.profile(assignee);
    const occurrence=this.occurrence(id,revision,date);if(occurrence.completed_at)throw new Error('Reopen the chore before assigning it.');
    this.db.prepare('UPDATE chore_occurrences SET assignee_id=?,revision=revision+1 WHERE id=?').run(assignee,id);
    this.log(occurrence.chore_id,'reassigned',{occurrenceId:id,from:occurrence.assignee_id,to:assignee,actor});
  }).immediate();}
}
