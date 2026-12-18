import { device, fresh } from './offline-device';
import {expect,test} from 'vitest';
import {mkdtempSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createDatabase} from '../../src/lib/server/db';
import {createProject,createTask,exportData,getBacklog,getOrderedBacklog,getProject,getProjectTasks,getTask,importData,setProjectCompleted,setTaskState} from '../../src/lib/server/repository';

test('completing and reopening a project preserves its tasks, order, and completion timestamp',()=>{
 const db=createDatabase(':memory:').sqlite;
 try{
  const p=createProject('Finish project',db),task=createTask({title:'Still open',projectIds:[p]},db);
  const before=getTask(task,db);setProjectCompleted(p,true,db);const completed=getProject(p,db);
  expect(completed).toMatchObject({state:'archived',completed_at:expect.any(String)});
  setProjectCompleted(p,true,db);expect(getProject(p,db)?.completed_at).toBe(completed?.completed_at);
  expect(getTask(task,db)).toEqual(before);expect(getProjectTasks(p,db).map(t=>t.id)).toEqual([task]);
  const snapshot=exportData(db);importData(snapshot,db);
  const restored=getProject(p,db)!;
  expect(restored.key).toEqual(expect.any(String));
  expect(restored.key).not.toBe(completed!.key);
  expect(restored).toEqual({...completed,key:restored.key});
  setProjectCompleted(p,false,db);expect(getProject(p,db)).toMatchObject({state:'active',completed_at:null});
  expect(()=>setProjectCompleted(999,true,db)).toThrow('Project not found');
 }finally{db.close();}
});

test('project None filters unassigned open and completed tasks without changing personal order',()=>{
 const db=createDatabase(':memory:').sqlite;
 try{
  const p=createProject('Project',db),a=createTask({title:'Unassigned'},db),b=createTask({title:'Assigned',projectIds:[p]},db);
  setProjectCompleted(p,true,db);
  expect(getOrderedBacklog({project:'none'},db,1).map(t=>t.id)).toEqual([a]);
  expect(getBacklog({project:p},db).map(t=>t.id)).toEqual([b]);
  setTaskState(a,'completed',db);setTaskState(b,'completed',db);
  expect(getBacklog({project:'none',state:'completed'},db).map(t=>t.id)).toEqual([a]);
 }finally{db.close();}
});

test('existing databases and older snapshots gain project completion dates without losing data',()=>{
 const dir=mkdtempSync(join(tmpdir(),'anii-project-completion-')),path=join(dir,'life.db');let db=createDatabase(path).sqlite;
 try{
  const p=createProject('Existing project',db);const t=createTask({title:'Existing task',projectIds:[p]},db);
  db.exec('ALTER TABLE projects DROP COLUMN completed_at');db.close();db=createDatabase(path).sqlite;
  expect(getProject(p,db)).toMatchObject({state:'active',completed_at:null});expect(getTask(t,db)?.project_ids).toEqual([p]);
  expect(readdirSync(join(dir,'backups')).filter(n=>n.startsWith('life-before-project-completion-'))).toHaveLength(1);
  const snapshot=exportData(db) as any;for(const project of snapshot.tables.projects)delete project.completed_at;
  importData(snapshot,db);expect(getProject(p,db)?.completed_at).toBeNull();expect(db.pragma('foreign_key_check')).toEqual([]);
  db.close();db=createDatabase(path).sqlite;expect(readdirSync(join(dir,'backups')).filter(n=>n.startsWith('life-before-project-completion-'))).toHaveLength(1);
 }finally{if(db.open)db.close();rmSync(dir,{recursive:true,force:true});}
});

test.each(['delete', 'complete'])('a stale Project %s cannot erase a newer completion after a sync', action => {
  const db = fresh();
  const id = createProject('Pack', db);
  setProjectCompleted(id, true, db);
  const d = device(db);
  const { stateVersion } = d.view('project', {id}).project;
  expect(stateVersion).toBe(1);
  setProjectCompleted(id, false, db);
  setProjectCompleted(id, true, db);
  d.sync();
  expect(() => d.save('project', action, {completed: false, stateVersion}, {id})).toThrow(/completion changed/i);
  d.expectClean();
  expect(d.view('project', {id}).project).toMatchObject({state: 'archived', stateVersion: 3});
  d.save('project', action, {completed: false, stateVersion: 3}, {id});
  d.sync();
  d.expectClean();
  expect(getProject(id, db)?.state).toBe(action === 'complete' ? 'active' : undefined);
});

test.each(['rename','delete'])('Project list %s ignores a stray detail query ID', action => {
  const db = fresh();
  const selected = createProject('Selected',db), stray = createProject('Stray',db);
  const d = device(db);
  d.save('projects',action,{id:selected,name:'New name'},{id:stray});
  d.sync();
  d.expectClean();
  expect(getProject(stray,db)?.name).toBe('Stray');
  expect(getProject(selected,db)?.name).toBe(action==='rename'?'New name':undefined);
});

test('Project detail needs its route and deletion observes the confirmed name', () => {
  const db = fresh();
  const id = createProject('Renamed',db);
  const d = device(db);
  expect(()=>d.save('project','delete',{id})).toThrow(/project/i);
  expect(()=>d.save('project','delete',{baseName:'Original'},{id})).toThrow(/renamed/i);
  d.expectClean();
});
