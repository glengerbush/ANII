import { z } from 'zod';
import { database } from './db';
import { validDate } from '$lib/calendar';
import { acceptProposal, addDependency, assignTask, createProject, createTask, fallbackProfileId, getProfile, getTask, messageForCapture, removeDependency, setTaskState, updateTask, type Sqlite } from './repository';
const localRef=z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/);
const reference=z.union([z.number().int().positive(),localRef]);
const date=z.string().refine(validDate,'Choose a valid calendar date (YYYY-MM-DD).');
const fields={
  title:z.string().trim().min(1).max(300), details:z.string().max(10000),
  duration:z.enum(['15m','30m','1h','2h+']).nullable(), dueAt:date.nullable(),
  remainingEffortMinutes:z.number().int().min(0).max(525600).nullable(), leadTimeDays:z.number().int().min(0).max(3650),
  projectIds:z.array(reference).max(100),
  schedule:z.object({startDate:date,assigneeId:z.number().int().positive().nullable()}).strict().nullable(),
  state:z.enum(['open','completed'])
};
const taskFields=z.object(fields).strict();
const newTask=taskFields.partial().extend({ref:localRef,title:fields.title,projectId:z.number().int().positive().nullable().optional()}).strict();
const taskEdit=z.object({id:z.number().int().positive(),changes:taskFields.partial().refine(value=>Object.keys(value).length>0,'Choose fields to edit.')}).strict();
const edge=z.object({task:reference,prerequisite:reference}).strict();
export const changeSetSchema=z.object({
  message:z.string().max(2000).default(''),clarification:z.boolean().default(false),
  projects:z.array(z.object({ref:localRef,name:z.string().trim().min(1).max(300)}).strict()).max(10).default([]),
  tasks:z.array(newTask).max(10).default([]),updates:z.array(taskEdit).max(20).default([]),
  dependencies:z.array(edge).max(20).default([]),removeDependencies:z.array(edge).max(20).default([])
}).strict();
export type ChangeSet=z.infer<typeof changeSetSchema>;
type Changes=z.infer<typeof taskEdit>['changes'];
export type ReviewItem={heading:string;lines:string[]};
function key(ref:number|string){return `${typeof ref==='number'?'id':'new'}:${ref}`;}
function snapshot(id:number,db:Sqlite){
  const task=getTask(id,db);if(!task||task.state==='dropped')throw new Error(`Task #${id} no longer exists`);
  return {title:task.title,details:task.details,duration:task.duration_bucket,dueAt:task.due_at,remainingEffortMinutes:task.remaining_effort_minutes,
    leadTimeDays:task.lead_time_days,projectIds:[...task.project_ids].sort((a,b)=>a-b),
    schedule:task.start_date?{startDate:task.start_date,assigneeId:task.assignee_id}:null,state:task.state};
}
const hasChanges=(plan:ChangeSet)=>Boolean(plan.projects.length||plan.tasks.length||plan.updates.length||plan.dependencies.length||plan.removeDependencies.length);
export function validateChangeSet(raw:unknown,db:Sqlite=database.sqlite){
  const plan=changeSetSchema.parse(raw),refs=new Set(plan.tasks.map(task=>task.ref)),projectRefs=new Set(plan.projects.map(project=>project.ref));
  if(refs.size!==plan.tasks.length)throw new Error('New task references must be unique');
  if(projectRefs.size!==plan.projects.length)throw new Error('New project references must be unique');
  if(new Set(plan.updates.map(edit=>edit.id)).size!==plan.updates.length)throw new Error('Combine edits for the same task');
  if(plan.clarification&&hasChanges(plan))throw new Error('Clarification cannot also change tasks or projects');
  const names=new Set<string>();
  for(const project of plan.projects){
    const name=project.name.toLocaleLowerCase();
    if(names.has(name)||db.prepare('SELECT id FROM projects WHERE name=? COLLATE NOCASE').get(project.name))throw new Error(`Project “${project.name}” already exists; use the existing project.`);
    names.add(name);
  }
  const existingTasks:Record<number,string>={};
  const taskExists=(ref:number|string)=>{
    if(typeof ref==='string'){if(!refs.has(ref))throw new Error(`Unknown new task reference: ${ref}`);}
    else existingTasks[ref]=snapshot(ref,db).title;
  };
  const validateFields=(change:Changes)=>{
    for(const project of change.projectIds??[]){
      if(typeof project==='string'){if(!projectRefs.has(project))throw new Error(`Unknown new project reference: ${project}`);}
      else if(!db.prepare('SELECT id FROM projects WHERE id=?').get(project))throw new Error('A proposed project no longer exists');
    }
    if(change.schedule?.assigneeId!=null&&!getProfile(change.schedule.assigneeId,db))throw new Error('The assigned user no longer exists');
  };
  for(const task of plan.tasks){
    if(task.projectId!==undefined&&task.projectIds!==undefined)throw new Error('Use projectIds or projectId, not both');
    validateFields({...task,projectIds:task.projectIds??(task.projectId?[task.projectId]:[])});
  }
  for(const edit of plan.updates){
    taskExists(edit.id);validateFields(edit.changes);
    if(edit.changes.schedule&&getTask(edit.id,db)?.state==='completed'&&edit.changes.state!=='open')throw new Error('Reopen a completed task before changing its schedule');
  }
  const graph=new Map<string,string[]>();
  for(const row of db.prepare('SELECT task_id,prerequisite_task_id FROM dependencies').all() as {task_id:number;prerequisite_task_id:number}[])graph.set(key(row.task_id),[...(graph.get(key(row.task_id))??[]),key(row.prerequisite_task_id)]);
  const removed=new Set<string>();
  for(const edge of plan.removeDependencies){
    taskExists(edge.task);taskExists(edge.prerequisite);
    const from=key(edge.task),to=key(edge.prerequisite),id=`${from}>${to}`;
    if(removed.has(id))throw new Error('Duplicate dependency removal');removed.add(id);
    if(!(graph.get(from)??[]).includes(to))throw new Error('The dependency to remove no longer exists');
    graph.set(from,graph.get(from)!.filter(value=>value!==to));
  }
  const edges=new Set<string>();
  for(const edge of plan.dependencies){
    taskExists(edge.task);taskExists(edge.prerequisite);
    const from=key(edge.task),to=key(edge.prerequisite),edgeKey=`${from}>${to}`;
    if(edges.has(edgeKey))throw new Error('Duplicate proposed dependency');edges.add(edgeKey);
    if(removed.has(edgeKey))throw new Error('Cannot add and remove the same dependency');
    if((graph.get(from)??[]).includes(to))throw new Error('This dependency already exists');
    const pending=[to],seen=new Set<string>();
    while(pending.length){const current=pending.pop()!;if(current===from)throw new Error('Dependency would create a cycle');if(!seen.has(current)){seen.add(current);pending.push(...(graph.get(current)??[]));}}
    graph.set(from,[...(graph.get(from)??[]),to]);
  }
  return {...plan,existingTasks};
}
function review(plan:ReturnType<typeof validateChangeSet>,db:Sqlite):ReviewItem[]{
  const taskName=(ref:number|string)=>typeof ref==='number'?`${plan.existingTasks[ref]} (#${ref})`:plan.tasks.find(t=>t.ref===ref)!.title;
  const projectName=(ref:number|string)=>typeof ref==='string'?`New: ${plan.projects.find(p=>p.ref===ref)!.name}`:(db.prepare('SELECT name FROM projects WHERE id=?').get(ref) as {name:string}).name;
  const labels:Record<string,string>={title:'Title',details:'Notes',duration:'Duration',dueAt:'Due date',remainingEffortMinutes:'Remaining effort (minutes)',leadTimeDays:'Lead time (days)',projectIds:'Projects',schedule:'Schedule',state:'State'};
  const display=(field:string,value:any):string=>{
    if(field==='projectIds')return value.length?value.map(projectName).join(', '):'No projects';
    if(field==='schedule')return value?`${value.startDate} · ${value.assigneeId===null?'Everyone':getProfile(value.assigneeId,db)!.name}`:'No one · unscheduled';
    return value===null||value===''?'None':String(value);
  };
  const lines=(changes:Changes,before?:ReturnType<typeof snapshot>)=>Object.entries(changes).map(([field,value])=>`${labels[field]}: ${before?`${display(field,before[field as keyof typeof before])} → `:''}${display(field,value)}`);
  return [
    ...plan.projects.map(project=>({heading:`New project: ${project.name}`,lines:[]})),
    ...plan.tasks.map(({ref,projectId,...task})=>({heading:`New task: ${task.title}`,lines:lines({...task,...(projectId!==undefined?{projectIds:projectId?[projectId]:[]}: {})})})),
    ...plan.updates.map(edit=>({heading:`Edit task: ${taskName(edit.id)}`,lines:lines(edit.changes,snapshot(edit.id,db))})),
    ...plan.removeDependencies.map(edge=>({heading:'Remove dependency',lines:[`${taskName(edge.task)} no longer depends on ${taskName(edge.prerequisite)}.`]})),
    ...plan.dependencies.map(edge=>({heading:'Add required dependency',lines:[`${taskName(edge.task)} depends on ${taskName(edge.prerequisite)}.`]}))
  ];
}
export function saveAiResult(messageId:number,raw:unknown,model:string,db:Sqlite=database.sqlite){
  return db.transaction(()=>{
    messageForCapture(messageId,db);const plan=validateChangeSet(raw,db);let proposalCount=0;
    if(hasChanges(plan)){
      const beforeTasks=Object.fromEntries(plan.updates.map(edit=>[edit.id,snapshot(edit.id,db)]));
      const payload={...plan,beforeTasks,review:review(plan,db)};
      db.prepare("INSERT INTO ai_proposals(message_id,kind,schema_version,payload,status,model,prompt_version) VALUES(?,'task_changes',3,?,'pending',?,'capture-v3')").run(messageId,JSON.stringify(payload),model);proposalCount=1;
    }
    if(plan.message)db.prepare("INSERT INTO messages(role,content,model,prompt_version) VALUES('assistant',?,?,'capture-v3')").run(plan.message,model);
    return {proposalCount,message:plan.message,clarification:plan.clarification};
  })();
}
export function acceptAiProposal(id:number,db:Sqlite=database.sqlite,creatorId:number|null=null,reviewVersion?:number){
  const row=db.prepare('SELECT kind FROM ai_proposals WHERE id=?').get(id) as {kind:string}|undefined;
  if(row?.kind!=='task_changes')return acceptProposal(id,db,creatorId);
  return db.transaction(()=>{
    const proposal=db.prepare('SELECT * FROM ai_proposals WHERE id=?').get(id) as any;
    if(proposal.status!=='pending')throw new Error('Proposal is no longer pending');
    if(proposal.schema_version>=3&&reviewVersion!==undefined&&reviewVersion!==3)throw new Error('Reload ANII or update the Android app to review these changes before accepting.');
    const {existingTasks:_,beforeTasks,review:__,...raw}=JSON.parse(proposal.payload);
    const plan=validateChangeSet(raw,db),ids=new Map<string,number>(),projects=new Map<string,number>();
    for(const edit of plan.updates){
      if(!beforeTasks?.[edit.id]||JSON.stringify(snapshot(edit.id,db))!==JSON.stringify(beforeTasks[edit.id]))throw new Error(`Task #${edit.id} changed since this suggestion. Dismiss it and ask again.`);
    }
    const actor=creatorId??fallbackProfileId(db);
    for(const project of plan.projects)projects.set(project.ref,createProject(project.name,db));
    const projectId=(ref:number|string)=>typeof ref==='number'?ref:projects.get(ref)!;
    const apply=(taskId:number,changes:Changes)=>{
      const {schedule,state,projectIds,...content}=changes;
      updateTask(taskId,{...content,...(projectIds!==undefined?{projectIds:projectIds.map(projectId)}:{})},db);
      if(state==='open')setTaskState(taskId,'open',db,actor);
      if(schedule!==undefined)assignTask(taskId,schedule?schedule.assigneeId:'none',schedule?.startDate,db);
      if(state==='completed')setTaskState(taskId,'completed',db,actor);
    };
    for(const {ref,projectId:legacyProject,schedule,state,projectIds,...task} of plan.tasks){
      const taskId=createTask({...task,projectIds:projectIds?.map(projectId)??(legacyProject?[legacyProject]:[])},db,creatorId);ids.set(ref,taskId);
      if(schedule!==undefined||state!==undefined)apply(taskId,{schedule,state});
    }
    for(const edit of plan.updates)apply(edit.id,edit.changes);
    const resolve=(ref:number|string)=>typeof ref==='number'?ref:ids.get(ref)!;
    for(const edge of plan.removeDependencies)removeDependency(resolve(edge.task),resolve(edge.prerequisite),db);
    for(const edge of plan.dependencies)addDependency(resolve(edge.task),resolve(edge.prerequisite),db,proposal.message_id);
    db.prepare("UPDATE ai_proposals SET status='accepted',resolved_at=CURRENT_TIMESTAMP,result_type='task_changes',result_id=NULL WHERE id=?").run(id);
    db.prepare("INSERT INTO events(entity_type,entity_id,event_type,data) VALUES('proposal',?,'accepted',?)").run(id,JSON.stringify({taskIds:Object.fromEntries(ids),projectIds:Object.fromEntries(projects),updates:plan.updates,dependencies:plan.dependencies,removeDependencies:plan.removeDependencies}));
    return Object.fromEntries(ids);
  })();
}
