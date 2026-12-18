import { test, expect } from 'vitest';
import { GET, POST } from '../../src/routes/api/mobile/[view]/+server';
import { createProject, getProject, setProjectCompleted, createTask, createProfile, getBacklog, getTask, getNow, today } from '../../src/lib/server/repository';
import { taskActions } from '../../src/lib/server/task-actions';
import { shiftDate } from '../../src/lib/calendar';
function event(view:string, body?:unknown, profile=1, query='') {
  const url=new URL(`http://localhost/api/mobile/${view}${query?'?'+query:''}`);
  return {params:{view},url,cookies:{get:()=>String(profile)},request:new Request(url,body===undefined?{}:{method:'POST',headers:{'content-type':'application/json','x-anii-client':'android-v1'},body:JSON.stringify(body)})} as any;
}
test.each(['web','android'])('%s accepts only the public key of the actual task',async transport=>{
  const target=createTask({title:'Key target'}),other=createTask({title:'Unrelated'});
  const tasks=getBacklog();
  const key=(id:number)=>tasks.find(t=>t.id===id)!.key;
  const web=taskActions('backlog');
  for(const action of ['edit','schedule','plan','state','deleteTask'] as const){
    const field=action==='plan'||action==='schedule'?'taskId':'id';
    const send=async(taskKey:string)=>{
      const fields={id:String(other),taskId:String(other),[field]:String(target),taskKey,
        title:'Changed',state:'completed',assigneeId:'1',planned:'true',planDate:today()};
      const request=event('backlog',{action,fields});
      if(transport==='android')return (await POST(request)).status;
      request.request=new Request(request.url,{method:'POST',body:new URLSearchParams(fields)});
      const result=await web[action](request);
      return result && 'success' in result && result.success ? 200 : result?.status;
    };
    expect(await send(key(other))).toBe(400);
    expect(await send(key(target))).toBe(200);
    expect(getTask(other)).toMatchObject({title:'Unrelated',state:'open'});
  }
});
test('native queue and completion share web domain behavior and profile attribution',async()=>{
  const profile=createProfile(`Mobile ${crypto.randomUUID()}`),id=createTask({title:`Mobile task ${crypto.randomUUID()}`});
  const fields={profileId:String(profile),planDate:today(),taskId:String(id),planned:'true'};
  expect((await POST(event('backlog',{action:'plan',fields},profile))).status).toBe(200);
  expect(getNow(today(),undefined,profile).some(t=>t.id===id)).toBe(true);
  const view=await (await GET(event('now',undefined,profile))).json();
  expect(view).toMatchObject({apiVersion:1,activeProfile:{id:profile},data:{tasks:expect.arrayContaining([expect.objectContaining({id})])}});
  expect((await POST(event('now',{action:'state',fields:{...fields,id:String(id),state:'completed'}},profile))).status).toBe(200);
  expect(getTask(id)?.state).toBe('completed');
  expect(getNow(today(),undefined,profile).some(t=>t.id===id)).toBe(false);
});
test('native mutations retain profile, day and validation guards',async()=>{
  const profile=createProfile(`Mismatch ${crypto.randomUUID()}`),id=createTask({title:'Unchanged'});
  for(const fields of [{id:String(id),state:'completed',profileId:String(profile)},{id:String(id),state:'completed',profileId:'1',planDate:'2000-01-01'},{id:String(id),state:'unsupported',profileId:'1'}]){
    const response=await POST(event('backlog',{action:'state',fields}));expect(response.status).toBe(400);expect((await response.json()).error).toBeTruthy();
  }
  expect(getTask(id)?.state).toBe('open');
});
test('mobile transport rejects browser forms, malformed bodies, and unknown capabilities',async()=>{
  const form=event('backlog');form.request=new Request(form.url,{method:'POST',body:new URLSearchParams({action:'state'})});expect((await POST(form)).status).toBe(415);
  for(const body of [null,{action:'state',fields:null},{action:'state',fields:{id:3}},{action:'__proto__',fields:{}}])expect((await POST(event('backlog',body))).status).toBeGreaterThanOrEqual(400);
  expect((await POST(event('settings',{action:'restoreDatabase',fields:{}}))).status).toBe(404);
  expect((await GET(event('__proto__'))).status).toBe(404);
  expect((await GET(event('chat',undefined,1,'before=not-a-number'))).status).toBe(400);
});
test('mobile project completion preserves the task and exposes completed history',async()=>{
  const name=`Native project ${crypto.randomUUID()}`;
  expect((await POST(event('projects',{action:'create',fields:{name}}))).status).toBe(200);
  const projects=await (await GET(event('projects'))).json();const project=projects.data.projects.find((p:any)=>p.name===name);
  expect((await POST(event('project',{action:'create',fields:{title:'Keep this task'}},1,`id=${project.id}`))).status).toBe(200);
  expect((await POST(event('project',{action:'complete',fields:{completed:'true'}},1,`id=${project.id}`))).status).toBe(200);
  const result=await (await GET(event('project',undefined,1,`id=${project.id}`))).json();expect(result.data.project.state).toBe('archived');expect(result.data.tasks[0].state).toBe('open');
  const history=await (await GET(event('projects'))).json();expect(history.data.completedProjects.some((p:any)=>p.id===project.id)).toBe(true);
});
test('native chores accrue, reassign across Now queues, reject stale actions, and clear all on completion',async()=>{
  const person=createProfile(`Chores ${crypto.randomUUID()}`),other=createProfile(`Partner ${crypto.randomUUID()}`),title=`Dishes ${crypto.randomUUID()}`;
  const fields={profileId:String(person),planDate:today(),title,assigneeIds:JSON.stringify([person,other]),rule:JSON.stringify({startDate:shiftDate(today(),-2),frequency:'daily',interval:1,weekdays:[],monthDays:[],months:[]})};
  expect((await POST(event('chores',{action:'create',fields},person))).status).toBe(200);
  const read=async(view:string,profile:number)=>(await (await GET(event(view,undefined,profile))).json()).data;
  const due=(await read('now',person)).dueChores.find((c:any)=>c.title===title);
  expect(due).toMatchObject({occurrence_count:3,assignee_id:person});
  expect((await read('now',other)).dueChores.some((c:any)=>c.id===due.id)).toBe(false);
  const actionFields={profileId:String(person),planDate:today(),occurrenceId:String(due.id),revision:String(due.revision),completed:'true'};
  for(const override of [{profileId:String(other)},{planDate:'2000-01-01'},{revision:'999'}])expect((await POST(event('chores',{action:'choreComplete',fields:{...actionFields,...override}},person))).status).toBe(400);
  expect((await POST(event('now',{action:'choreAssign',fields:{...actionFields,assigneeId:String(other)}},person))).status).toBe(200);
  expect((await read('now',person)).dueChores.some((c:any)=>c.id===due.id)).toBe(false);
  const assigned=(await read('now',other)).dueChores.find((c:any)=>c.id===due.id);
  expect(assigned.occurrence_count).toBe(3);
  expect((await POST(event('chores',{action:'choreComplete',fields:actionFields},person))).status).toBe(400);
  expect((await POST(event('chores',{action:'choreComplete',fields:{...actionFields,profileId:String(other),revision:String(assigned.revision)}},other))).status).toBe(200);
  expect((await read('now',other)).dueChores.some((c:any)=>c.id===due.id)).toBe(false);
  expect((await read('chores',other)).completedChores.find((c:any)=>c.id===due.id)).toMatchObject({occurrence_count:3,completed_by:other});
});


test('web-backed native creation records the active profile and filters active and completed tasks',async()=>{
  const creator=createProfile(`Author ${crypto.randomUUID()}`),other=createProfile(`Assignee ${crypto.randomUUID()}`),title=`Attributed ${crypto.randomUUID()}`;
  expect((await POST(event('backlog',{action:'create',fields:{title}},creator))).status).toBe(200);
  const read=async(query:string)=>(await (await GET(event('backlog',undefined,creator,query))).json()).data;
  const result=await read(`creator=${creator}`),task=result.tasks.find((t:any)=>t.title===title);
  expect(task.creator_id).toBe(creator);
  expect((await read(`creator=${other}`)).tasks.some((t:any)=>t.id===task.id)).toBe(false);
  expect((await POST(event('backlog',{action:'schedule',fields:{taskId:String(task.id),startDate:today(),assigneeId:String(other)}},creator))).status).toBe(200);
  expect((await read(`creator=${creator}&assignee=${other}`)).tasks.map((t:any)=>t.id)).toEqual([task.id]);
  expect((await POST(event('backlog',{action:'state',fields:{id:String(task.id),state:'completed'}},creator))).status).toBe(200);
  const completed=await read(`creator=${creator}&assignee=${other}`);
  expect(completed.tasks).toEqual([]);expect(completed.completedTasks.map((t:any)=>t.id)).toEqual([task.id]);
  expect((await read(`creator=${other}&assignee=${other}`)).completedTasks).toEqual([]);
});

test.each(['edit','schedule','plan','state','deleteTask'])('mobile %s accepts only the intended Task key',async(action)=>{
  const id=createTask({title:'Keyed'}),other=createTask({title:'Untouched'});
  const {data:{tasks}}=await (await GET(event('backlog'))).json();
  const key=(target:number)=>tasks.find((t:{id:number})=>t.id===target).key;
  const submit=(taskKey:string)=>POST(event('backlog',{action,fields:{
    id:String(id),taskId:String(id),taskKey,title:'New',assigneeId:'1',state:'completed',planDate:today(),
  }}));
  expect((await submit(key(other))).status).toBe(400);
  expect(getTask(id)).toMatchObject({title:'Keyed',state:'open',start_date:null});
  expect((await submit(key(id))).status).toBe(200);
});

test.each(['delete', 'complete'])('direct Project %s preserves a newer completion', async action => {
  const id = createProject('Trip ' + crypto.randomUUID());
  setProjectCompleted(id, true);
  const page = await (await GET(event('project', undefined, 1, 'id=' + id))).json();
  expect.soft(page.data.project.stateVersion).toBe(1);
  setProjectCompleted(id, false);
  setProjectCompleted(id, true);
  const send = (stateVersion: string) => POST(event('project', {
    action, fields: {id: String(id), completed: 'false', stateVersion},
  }, 1, 'id=' + id));
  expect((await send('1')).status).toBe(400);
  expect(getProject(id)).toMatchObject({state: 'archived', stateVersion: 3});
  expect((await send('3')).status).toBe(200);
  expect(getProject(id)?.state).toBe(action === 'complete' ? 'active' : undefined);
});

test('Project list and detail choose their own target and reject stale deletion names',async()=>{
  const id=String(createProject('Garden')), other=String(createProject('Errands'));
  const post=(view:string,action:string,fields:Record<string,string>)=>POST(event(view,{action,fields},1,'id='+other));
  expect((await post('projects','rename',{id,name:'Greenhouse'})).status).toBe(200);
  expect((await post('project','rename',{id,name:'Travel'})).status).toBe(200);
  expect((await post('projects','delete',{id,baseName:'Garden'})).status).toBe(400);
  expect(getProject(Number(id))?.name).toBe('Greenhouse');
  expect(getProject(Number(other))?.name).toBe('Travel');
});
