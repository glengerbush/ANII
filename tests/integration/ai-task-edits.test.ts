import {afterEach,beforeEach,expect,test,vi} from 'vitest';
import {createDatabase} from '../../src/lib/server/db';
import {acceptAiProposal,saveAiResult,validateChangeSet} from '../../src/lib/server/ai-proposals';
import {assignTask,removeFromPlan,addDependency,renameProject,renameProfile,createProfile,createProject,createTask,getDependencies,getNow,getTask,listProjects,recordMessage,setTaskState,setProjectCompleted,today,updateTask} from '../../src/lib/server/repository';
import {runLookup} from '../../src/lib/server/ai-tools';
import {captureAgent} from '../../src/lib/server/capture-agent';
import {chatEvents,chatResponse} from '../fixtures/ai/stream';
let db:ReturnType<typeof createDatabase>['sqlite'];
beforeEach(()=>{db=createDatabase(':memory:').sqlite;});
afterEach(()=>{db.close();vi.unstubAllGlobals();});
function propose(plan:unknown){const id=recordMessage('Requested changes',db);saveAiResult(id,plan,'test',db);return (db.prepare('SELECT id FROM ai_proposals WHERE message_id=?').get(id) as {id:number}).id;}

test('one reviewed change set creates projects and edits all user-editable task fields',()=>{
  const person=createProfile('Pat',db),oldProject=createProject('Old',db),task=createTask({title:'Original',details:'Keep until accepted',projectId:oldProject},db);
  const prerequisite=createTask({title:'Old prerequisite'},db);addDependency(task,prerequisite,db);
  const id=propose({projects:[{ref:'home',name:'Home'}],tasks:[{ref:'prep',title:'Prepare',projectIds:['home']}],
    updates:[{id:task,changes:{title:'Renamed',details:'New notes',duration:'1h',dueAt:'2026-12-20',remainingEffortMinutes:90,leadTimeDays:2,projectIds:['home'],schedule:{startDate:today(db),assigneeId:person},state:'open'}}],
    removeDependencies:[{task,prerequisite}],dependencies:[{task,prerequisite:'prep'}]});
  expect(getTask(task,db)?.title).toBe('Original');expect(listProjects(db).map(p=>p.name)).toEqual(['Old']);
  const stored=JSON.parse((db.prepare('SELECT payload FROM ai_proposals WHERE id=?').get(id) as {payload:string}).payload);
  expect(stored.review).toEqual(expect.arrayContaining([expect.objectContaining({heading:'New project: Home'}),expect.objectContaining({lines:expect.arrayContaining(['Title: Original → Renamed','Schedule: No one · unscheduled → '+today(db)+' · Pat'])})]));
  const ids=acceptAiProposal(id,db,1) as Record<string,number>;
  const home=listProjects(db).find(p=>p.name==='Home')!;
  expect(getTask(task,db)).toMatchObject({title:'Renamed',details:'New notes',duration_bucket:'1h',due_at:'2026-12-20',remaining_effort_minutes:90,lead_time_days:2,project_ids:[home.id],start_date:today(db),assignee_id:person});
  expect(getTask(ids.prep,db)?.project_ids).toEqual([home.id]);
  expect(getDependencies(task,db).prerequisites).toMatchObject([{prerequisite_task_id:ids.prep}]);
  expect(getNow(undefined,db,person).map(t=>t.id)).toContain(task);
  expect(getNow(undefined,db,1).map(t=>t.id)).not.toContain(task);
});

test('patches preserve omitted values, clear optional values, and complete/reopen through Planning',()=>{
  const task=createTask({title:'Retain',details:'Notes',duration:'2h+',dueAt:'2026-12-20',remainingEffortMinutes:120,leadTimeDays:3,projectIds:[createProject('Home',db)]},db);
  acceptAiProposal(propose({updates:[{id:task,changes:{schedule:{startDate:today(db),assigneeId:null}}}]}),db,1);
  expect(getTask(task,db)).toMatchObject({title:'Retain',details:'Notes',duration_bucket:'2h+',remaining_effort_minutes:120,assignee_id:null});
  expect(getNow(undefined,db,1).map(t=>t.id)).toContain(task);
  acceptAiProposal(propose({updates:[{id:task,changes:{state:'completed'}}]}),db,1);
  expect(getTask(task,db)?.state).toBe('completed');expect(getNow(undefined,db,1)).toEqual([]);
  acceptAiProposal(propose({updates:[{id:task,changes:{state:'open',duration:null,dueAt:null,remainingEffortMinutes:null,leadTimeDays:0,details:'',projectIds:[],schedule:null}}]}),db,1);
  expect(getTask(task,db)).toMatchObject({title:'Retain',details:'',duration_bucket:null,due_at:null,remaining_effort_minutes:null,lead_time_days:0,project_ids:[],start_date:null,state:'open'});
  expect(db.prepare('SELECT * FROM task_completions WHERE task_id=?').all(task)).toEqual([]);
});

test('stale edits and failed changes leave the entire proposal pending without creating projects',()=>{
  const task=createTask({title:'Before'},db),id=propose({projects:[{ref:'new',name:'New'}],updates:[{id:task,changes:{title:'AI edit'}}]});
  updateTask(task,{details:'Changed elsewhere'},db);
  expect(()=>acceptAiProposal(id,db,1)).toThrow(/changed since/);expect(listProjects(db)).toEqual([]);
  expect(getTask(task,db)?.title).toBe('Before');
  const other=createTask({title:'Other'},db),rollback=propose({projects:[{ref:'new',name:'New'}],updates:[{id:task,changes:{title:'AI edit'}}],dependencies:[{task,prerequisite:other}]});
  db.exec("CREATE TRIGGER reject_edge BEFORE INSERT ON dependencies BEGIN SELECT RAISE(ABORT,'failed write'); END;");
  expect(()=>acceptAiProposal(rollback,db,1)).toThrow(/failed write/);
  expect(listProjects(db)).toEqual([]);expect(getTask(task,db)?.title).toBe('Before');
  expect(db.prepare('SELECT status FROM ai_proposals WHERE id=?').get(rollback)).toEqual({status:'pending'});
});

test('validation rejects invalid fields, missing references, duplicate projects and dependency cycles',()=>{
  const task=createTask({title:'Task'},db),other=createTask({title:'Other'},db);createProject('Home',db);
  for(const changes of [{title:' '},{duration:'3h'},{dueAt:'2026-02-30'},{remainingEffortMinutes:-1},{leadTimeDays:4000},{projectIds:[999]},{schedule:{startDate:today(db),assigneeId:999}},{creatorId:1},{state:'dropped'},{}]){
    expect(()=>validateChangeSet({updates:[{id:task,changes}]},db)).toThrow();
  }
  expect(()=>validateChangeSet({projects:[{ref:'home',name:'home'}]},db)).toThrow(/already exists/);
  expect(()=>validateChangeSet({tasks:[{ref:'x',title:'Task',projectIds:['missing']}]},db)).toThrow(/Unknown new project/);
  expect(()=>validateChangeSet({clarification:true,projects:[{ref:'p',name:'New'}]},db)).toThrow(/Clarification/);
  addDependency(task,other,db);
  expect(()=>validateChangeSet({dependencies:[{task:other,prerequisite:task}]},db)).toThrow(/cycle/);
  expect(()=>validateChangeSet({removeDependencies:[{task,prerequisite:other}],dependencies:[{task:other,prerequisite:task}]},db)).not.toThrow();
});

test('project and user lookup supports literal search and pagination',()=>{
  const project=createProject('100% Home_',db),person=createProfile('Pat_100%',db);
  expect(runLookup('search_projects',{query:'100% Home_'},db)).toMatchObject({projects:[{id:project,name:'100% Home_'}]});
  expect(runLookup('search_profiles',{query:'Pat_100%'},db)).toMatchObject({profiles:[{id:person,name:'Pat_100%'}]});
  for(let i=0;i<21;i++)createProject(`Extra ${i}`,db);
  expect(runLookup('search_projects',{query:'Extra'},db)).toMatchObject({more:true,nextOffset:20});
  expect((runLookup('search_projects',{query:'Extra',offset:20},db) as any).projects).toHaveLength(1);
});

test('agent can discover a task and propose a project and field edit',async()=>{
  const task=createTask({title:'AI edit lookup'}),message=recordMessage('Create Renovation and put AI edit lookup in it');let calls=0;
  vi.stubGlobal('fetch',vi.fn(async(_url,init)=>{
    const request=JSON.parse(init.body);expect(request.messages[0].content).toContain('Current user:');
    if(calls++===0)return chatEvents([{choices:[{delta:{tool_calls:[{index:0,id:'lookup',function:{name:'get_tasks',arguments:JSON.stringify({ids:[task]})}}]},finish_reason:'tool_calls'}]}]);
    return chatResponse(JSON.stringify({projects:[{ref:'renovation',name:'Renovation'}],updates:[{id:task,changes:{projectIds:['renovation'],leadTimeDays:3}}]}));
  }));
  expect((await captureAgent(message)).plan).toMatchObject({projects:[{name:'Renovation'}],updates:[{id:task,changes:{leadTimeDays:3}}]});
});

test('unverified edit targets are rejected, including IDs returned by project lookups',async()=>{
  const project=createProject(`Looked up ${crypto.randomUUID()}`),message=recordMessage('Edit it');let calls=0;
  vi.stubGlobal('fetch',vi.fn(async()=>{
    if(calls++===0)return chatEvents([{choices:[{delta:{tool_calls:[{index:0,id:'lookup',function:{name:'search_projects',arguments:JSON.stringify({query:'Looked up'})}}]},finish_reason:'tool_calls'}]}]);
    return chatResponse(JSON.stringify({updates:[{id:project,changes:{title:'Wrong target'}}]}));
  }));
  await expect(captureAgent(message)).rejects.toMatchObject({code:'invalid_response',message:expect.stringContaining('without looking it up')});
});


test('clients must support the full review before accepting a new proposal',()=>{
  const id=propose({projects:[{ref:'p',name:'Reviewed project'}]});
  expect(()=>acceptAiProposal(id,db,1,0)).toThrow(/update the Android app/);
  expect(listProjects(db)).toEqual([]);
  acceptAiProposal(id,db,1,3);
  expect(listProjects(db).map(p=>p.name)).toEqual(['Reviewed project']);
});

test('AI rechecks completed Projects while preserving existing labels',()=>{
  const project=createProject('Work',db), task=createTask({title:'Old',projectId:project},db);
  const plan={tasks:[{ref:'new',title:'Draft',projectIds:[project]}]};
  const id=propose(plan);
  setProjectCompleted(project,true,db);
  expect(()=>acceptAiProposal(id,db,1,3)).toThrow(/reopen/i);
  expect(()=>propose(plan)).toThrow(/reopen/i);
  acceptAiProposal(propose({updates:[{id:task,changes:{title:'Edited',projectIds:[project]}}]}),db,1,3);
  expect(getTask(task,db)).toMatchObject({title:'Edited',project_ids:[project]});
  setProjectCompleted(project,false,db);
  expect(acceptAiProposal(id,db,1,3)).toMatchObject({new:expect.any(Number)});
});

test.each(['prerequisite','project','profile'])('a renamed %s requires a new review before approval',kind=>{
  const task=createTask({title:'Ship'},db), prerequisite=createTask({title:'Check address'},db);
  const project=createProject('Work',db),person=createProfile('Pat',db);
  const id=propose({tasks:[{ref:'new',title:'Payroll',projectIds:[project],schedule:{startDate:today(db),assigneeId:person}}],
    dependencies:[{task,prerequisite}]});
  if(kind==='prerequisite')updateTask(prerequisite,{title:'Revised'},db);
  if(kind==='project')renameProject(project,'Revised',db);
  if(kind==='profile')renameProfile(person,'Revised',db);
  expect(()=>acceptAiProposal(id,db,1,3)).toThrow(/changed since/);
  const pending=db.prepare("SELECT payload FROM ai_proposals WHERE id=? AND status='pending'").pluck().get(id) as string;
  const {review,reviewToken}=JSON.parse(pending);
  expect(JSON.stringify(review)).toContain('Revised');
  expect(()=>acceptAiProposal(id,db,1,3)).toThrow(/review/i);
  expect(getDependencies(task,db).prerequisites).toHaveLength(0);
  expect(db.prepare("SELECT count(*) FROM tasks WHERE title='Payroll'").pluck().get()).toBe(0);
  expect(acceptAiProposal(id,db,1,3,reviewToken)).toMatchObject({new:expect.any(Number)});
});

test.each(['completed','open'] as const)('a stale Capture proposal cannot repeat %s after an intervening state cycle', state => {
  const task = createTask({ title: 'Review report' }, db);
  const peer = createProfile('Peer', db);
  const original = state === 'open' ? 'completed' : 'open';
  if (original === 'completed') setTaskState(task, original, db, 1);
  const proposal = propose({updates:[{id:task,changes:{state}}]});
  setTaskState(task, state, db, peer);
  setTaskState(task, original, db, peer);
  const history = () => db.prepare('SELECT * FROM task_completions WHERE task_id=?').all(task);
  const before = history();
  expect(() => acceptAiProposal(proposal, db, 1)).toThrow(/changed since/);
  expect(getTask(task,db)?.state).toBe(original);
  expect(history()).toEqual(before);
  const payload = db.prepare('SELECT payload FROM ai_proposals WHERE id=?').pluck().get(proposal) as string;
  acceptAiProposal(proposal, db, 1, 3, JSON.parse(payload).reviewToken);
  expect(getTask(task,db)?.state).toBe(state);
});

test.each([true, false])('Capture rechecks an intervening dismissal for a recipient, Everyone %s', everyone => {
  const task = createTask({ title: 'Pack' }, db);
  const peer = createProfile('Taylor', db);
  const day = today(db);
  assignTask(task, null, day, db);
  const schedule = { startDate: day, assigneeId: everyone ? null : peer };
  const proposal = propose({updates: [{id: task, changes: {schedule}}]});
  removeFromPlan(task, day, db, peer);
  expect(() => acceptAiProposal(proposal, db, 1)).toThrow(/changed since/);
  expect(getNow(day, db, peer)).toEqual([]);
  const payload = db.prepare('SELECT payload FROM ai_proposals WHERE id=?').pluck().get(proposal) as string;
  const {review, reviewToken} = JSON.parse(payload);
  expect(JSON.stringify(review)).toMatch(/Taylor.*hid/);
  acceptAiProposal(proposal, db, 1, 3, reviewToken);
  expect(getNow(day, db, peer)).toMatchObject([{id:task}]);
});
