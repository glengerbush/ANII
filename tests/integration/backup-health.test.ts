import { afterEach, expect, test, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createDatabase, backupDatabase } from '$lib/server/db';
import { AutomaticBackup } from '$lib/server/db/automatic-backup';
import { calendarDate } from '$lib/calendar';
import { restoreUpload } from '$lib/server/database-restore';
import {
  createTask, currentPlanId, exportData, getTask, importData, saveSettings, scheduleTask, setTaskState, today, type SnapshotRow,
} from '$lib/server/repository';

const roots:string[]=[],connections:Database.Database[]=[];
function database(){
  const root=mkdtempSync(join(tmpdir(),'anii-restore-test-'));
  roots.push(root);
  const db=createDatabase(join(root,'live.db'));
  connections.push(db.sqlite);
  return {root,db,options:{liveDatabase:db,livePath:db.sqlite.name,stagingRoot:root}};
}
afterEach(()=>{
  vi.useRealTimers();
  for(const db of connections.splice(0))db.close();
  for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true});
});

test('an inaccessible backup folder triggers retries without stopping the app',async()=>{
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']});
  vi.spyOn(console,'error').mockImplementation(()=>{});
  const {root,db}=database();
  const folder=join(root,'backups');
  writeFileSync(folder,'collision');
  const job=new AutomaticBackup(()=>backupDatabase(db.sqlite.name,db));
  await job.run();
  expect(job.health()).toMatchObject({failed:true,stale:true,nextAttempt:Date.now()+60_000});
  createTask({title:'Still writable'},db.sqlite);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(job.health().nextAttempt).toBe(Date.now()+120_000);
  rmSync(folder);
  await job.run();
  expect(job.health()).toMatchObject({failed:false,stale:false});
  expect(job.health(Date.now()+3*3600_000).stale).toBe(true);
});

async function upload(source:ReturnType<typeof database>,format:'json'|'sqlite'){
  const path=join(source.root,'backup.db');
  if(format==='sqlite')await source.db.sqlite.backup(path);
  const file=new File([format==='sqlite'?readFileSync(path):JSON.stringify(exportData(source.db.sqlite))],'backup.'+format);
  const body=new FormData();
  body.set('file',file);body.set('confirmation','RESTORE');
  return {file,request:new Request('http://localhost/settings',{method:'POST',body})};
}

test.each(['json','sqlite'] as const)('staged %s restores more than 10 MB and preserves the previous database',async format=>{
  const source=database(),live=database();
  const before=createTask({title:'Keep this'},live.db.sqlite);
  const content='🔖\n'.repeat(20_000);
  let last=0;
  source.db.sqlite.transaction(()=>{
    for(let i=0;i<105;i++)last=createTask({title:'Large '+i,details:content+i},source.db.sqlite);
  })();
  const {file,request}=await upload(source,format);
  expect(file.size).toBeGreaterThan(10_000_000);
  const plan=currentPlanId(live.db.sqlite);
  const result=await restoreUpload(request,format,live.options);
  expect(getTask(last,live.db.sqlite)?.details).toBe(content+'104');
  expect(currentPlanId(live.db.sqlite)).not.toBe(plan);
  const previous=new Database(result.recoveryBackupPath,{readonly:true});
  connections.push(previous);
  expect(getTask(before,previous)?.title).toBe('Keep this');
},20_000);

test.each(['json','sqlite'] as const)('invalid %s timezone leaves generation and rows intact',async format=>{
  const source=database(),live=database();
  const id=createTask({title:'Survivor'},live.db.sqlite);
  const plan=currentPlanId(live.db.sqlite);
  source.db.sqlite.exec("UPDATE settings SET value='This/DoesNotExist' WHERE key='timezone'");
  const {request}=await upload(source,format);
  await expect(restoreUpload(request,format,live.options)).rejects.toThrow(/timezone/);
  expect(()=>importData(exportData(source.db.sqlite),live.db.sqlite)).toThrow(/timezone/);
  expect(currentPlanId(live.db.sqlite)).toBe(plan);
  expect(getTask(id,live.db.sqlite)?.title).toBe('Survivor');
  saveSettings({timezone:'Pacific/Kiritimati'},source.db.sqlite);
  importData(exportData(source.db.sqlite),live.db.sqlite);
  expect(today(live.db.sqlite)).toBe(calendarDate('Pacific/Kiritimati'));
});

test.each(['table','column'])('duplicate JSON %s keys never replace the live plan',async kind=>{
  const live=database();
  const id=createTask({title:'Original'},live.db.sqlite);
  const plan=currentPlanId(live.db.sqlite);
  const json=JSON.stringify(exportData(live.db.sqlite));
  const duplicate=kind==='table'?json.replace('"tasks":[','"tasks":[],"tasks":[')
    :json.replace('"title":"Original"','"title":"Original","title":"Replaced"');
  const body=new FormData();
  body.set('file',new File([duplicate],'bad.json'));body.set('confirmation','RESTORE');
  const request=new Request('http://localhost/settings',{method:'POST',body});
  await expect(restoreUpload(request,'json',live.options)).rejects.toThrow(/valid supported ANII database/);
  expect(currentPlanId(live.db.sqlite)).toBe(plan);
  expect(getTask(id,live.db.sqlite)?.title).toBe('Original');
});

test.each(['missing task ID', 'missing schedule target', 'invalid completion date'])(
  'rejects %s in JSON without replacing the live plan', async (damage) => {
    const {db, options} = database();
    const first = createTask({title: 'Unscheduled'}, db.sqlite);
    const second = createTask({title: 'Scheduled'}, db.sqlite);
    scheduleTask(second, today(db.sqlite), 1, db.sqlite);
    setTaskState(second, 'completed', db.sqlite, 1);
    const snapshot = exportData(db.sqlite);
    const {tables} = snapshot;
    if (damage === 'missing task ID') (tables.tasks[0] as SnapshotRow).id = null;
    if (damage === 'missing schedule target') (tables.task_schedules[0] as SnapshotRow).task_id = null;
    if (damage === 'invalid completion date') (tables.task_completions[0] as SnapshotRow).day_date = '2026-02-31';
    const extra = createTask({title: 'Newer than the backup'}, db.sqlite);
    const plan = currentPlanId(db.sqlite);
    const body = new FormData();
    body.set('file', new File([JSON.stringify(snapshot)], 'bad.json'));
    body.set('confirmation', 'RESTORE');
    const request = new Request('http://localhost/settings', {method: 'POST', body});
    await expect(restoreUpload(request, 'json', options)).rejects.toMatchObject({status: 400});
    expect(() => importData(snapshot, db.sqlite)).toThrow(/cannot be null|Invalid completion date/);
    expect(currentPlanId(db.sqlite)).toBe(plan);
    expect(getTask(first, db.sqlite)?.start_date).toBeNull();
    expect(getTask(extra, db.sqlite)?.title).toBe('Newer than the backup');
  },
);
