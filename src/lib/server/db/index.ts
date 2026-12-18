import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { randomUUID } from 'node:crypto';
import { AutomaticBackup } from './automatic-backup';
import { chmodSync, renameSync, rmSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import * as schema from './schema';
import {migrateChores} from './chores-migration';
import {migrateCalendar} from './calendar-migration';
import {migratePlacements} from './placement-migration';
import {migrateProjectOrder} from './project-order-migration';
import {migrateSync,migrateTaskHistory,prepareProjectMoves,prepareTaskVersions} from './sync-migration';
import {appRequestGate} from '$lib/server/request-gate';
import {cleanupStaleRestoreDirectories} from '$lib/server/restore-staging';
import { matchesText } from '$lib/domain/task-search';

export type AppDatabase = ReturnType<typeof createDatabase>;
export function createDatabase(path: string) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const sqlite = new Database(path);
  // SQLite LIKE treats punctuation as wildcards and folds only ASCII.
  // Filter before hydrating labels, dependencies and history.
  sqlite.function('matches_task_text', { deterministic: true, directOnly: true },
    (title, details, query) => Number(matchesText(title, details, query)));
  sqlite.pragma('foreign_keys = ON'); sqlite.pragma('journal_mode = WAL');
  const existing=Boolean(sqlite.prepare("SELECT 1 FROM sqlite_schema WHERE name='tasks'").get());
  if(!existing)sqlite.exec(readFileSync(resolve('drizzle/0000_initial.sql'),'utf8'));
  else {
    const needsPlanning=!sqlite.prepare("SELECT 1 FROM sqlite_schema WHERE name='task_placements'").get();
    const needsProjectOrder=!(sqlite.pragma('table_info(task_projects)') as {name:string}[]).some(column=>column.name==='position');
    const needsProjectCompletion=!(sqlite.pragma('table_info(projects)') as {name:string}[]).some(column=>column.name==='completed_at');
    const needsChores=!sqlite.prepare("SELECT 1 FROM sqlite_schema WHERE name='chores'").get();
    const needsCreator=!(sqlite.pragma('table_info(tasks)') as {name:string}[]).some(column=>column.name==='creator_id');
    const needsSync=!sqlite.prepare("SELECT 1 FROM sqlite_schema WHERE name='sync_meta'").get();
    const needsHistory=!needsSync&&!sqlite.prepare("SELECT 1 FROM sqlite_schema WHERE name='sync_task_history'").get();
    if(needsPlanning||needsProjectOrder||needsProjectCompletion||needsChores||needsCreator||needsSync||needsHistory){
      if(path!==':memory:'){
        const backups=resolve(dirname(path),'backups');mkdirSync(backups,{recursive:true,mode:0o700});
        const backup=resolve(backups,`life-before-${needsPlanning?'calendar':needsProjectOrder?'project-order':needsProjectCompletion?'project-completion':needsChores?'chores':needsCreator?'task-creator':needsSync?'sync':'task-history'}-${Date.now()}.db`);
        sqlite.prepare('VACUUM INTO ?').run(backup);chmodSync(backup,0o600);
      }
      sqlite.transaction(()=>{
        if(needsPlanning){
          if(!sqlite.prepare("SELECT 1 FROM sqlite_schema WHERE name='task_schedules'").get())migrateCalendar(sqlite);
          migratePlacements(sqlite);
        }
        if(needsProjectOrder)migrateProjectOrder(sqlite);
        if(needsProjectCompletion)sqlite.exec('ALTER TABLE projects ADD COLUMN completed_at TEXT');
        if(needsChores)migrateChores(sqlite);
        if(needsCreator)sqlite.exec('ALTER TABLE tasks ADD COLUMN creator_id INTEGER REFERENCES profiles(id) ON DELETE SET NULL');
        if(needsSync)migrateSync(sqlite);
        else if(needsHistory)migrateTaskHistory(sqlite);
      })();
    }
  }
  if(!existing)sqlite.transaction(()=>{
    migrateChores(sqlite);
    sqlite.exec('ALTER TABLE tasks ADD COLUMN creator_id INTEGER REFERENCES profiles(id) ON DELETE SET NULL');
    migrateSync(sqlite);
  })();
  prepareProjectMoves(sqlite);
  sqlite.exec(`CREATE INDEX IF NOT EXISTS chore_rule_history ON events(entity_id,id DESC)
    WHERE entity_type='chore' AND event_type IN ('updated','paused','resumed')`);
  prepareTaskVersions(sqlite);
  sqlite.exec(`CREATE INDEX IF NOT EXISTS chore_turn_history ON events(entity_id)
    WHERE entity_type='chore' AND event_type IN ('completed','reopened')`);
  sqlite.exec(`CREATE INDEX IF NOT EXISTS project_state_history ON events(entity_id)
    WHERE entity_type='project' AND event_type IN ('completed','reopened')`);
  sqlite.exec(`CREATE INDEX IF NOT EXISTS placement_move_history ON events(entity_id)
    WHERE entity_type='plan' AND event_type IN ('moved','backlog_moved')`);
  return { sqlite, orm: drizzle(sqlite, { schema }) };
}

export const databasePath = process.env.DATABASE_PATH ?? resolve('data/life.db');
cleanupStaleRestoreDirectories();
export const database = createDatabase(databasePath);

export async function backupDatabase(path=databasePath, db=database): Promise<string | null> {
  if(path===':memory:') return null;
  const backups=resolve(dirname(path),'backups'); mkdirSync(backups,{recursive:true,mode:0o700});chmodSync(backups,0o700);
  const day=new Date().toISOString().slice(0,10); const target=resolve(backups,`life-${day}.db`);
  // Publish only a verified, closed file. A failed retry leaves the previous
  // snapshot in place, even when reusing today's filename.
  const temp=target+'.'+randomUUID()+'.tmp';
  try{
    await db.sqlite.backup(temp);
    chmodSync(temp,0o600);
    const copy=new Database(temp,{readonly:true,fileMustExist:true});
    try{
      if(copy.pragma('integrity_check',{simple:true})!=='ok'||copy.prepare('PRAGMA foreign_key_check').get())
        throw Error('Backup integrity verification failed.');
    }finally{copy.close();}
    renameSync(temp,target);
    return target;
  }finally{
    for(const file of [temp,temp+'-wal',temp+'-shm'])rmSync(file,{force:true});
  }
}
const automatic=databasePath!==':memory:'?new AutomaticBackup(()=>appRequestGate.withShared(()=>backupDatabase())):null;
export const backupHealth=()=>automatic?.health()??null;
void automatic?.run();
