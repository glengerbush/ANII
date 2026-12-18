import Busboy from '@fastify/busboy';
import { JSONParser, TokenType } from '@streamparser/json';
import type Database from 'better-sqlite3';
import { createReadStream, createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { MAX_DATABASE_UPLOAD_BYTES, RESTORE_LIMIT_MB } from '$lib/restore-limits';
import { SNAPSHOT_TABLES, type SnapshotRows } from './repository';

export class DatabaseRestoreError extends Error {
  constructor(message:string,public status=400){super(message);this.name='DatabaseRestoreError';}
}

export async function receiveUpload(request:Request, path:string) {
  const type=request.headers.get('content-type')??'';
  if(!request.body || !type.startsWith('multipart/form-data'))throw new DatabaseRestoreError('Choose a backup file.');
  const fields=new FormData();
  const parser=new Busboy({headers:{'content-type':type},limits:{
    files:1,fileSize:MAX_DATABASE_UPLOAD_BYTES+1,fields:6,fieldSize:512,
  }});
  let invalid=false,tooLarge=false,empty=true;
  let write:Promise<void>|undefined;
  parser.on('field',(name,value,_,truncated)=>{
    if(truncated||fields.has(name))invalid=true;
    fields.set(name,value);
  });
  parser.on('fieldsLimit',()=>{invalid=true;});
  parser.on('filesLimit',()=>{invalid=true;});
  parser.on('file',(name,file)=>{
    if(name!=='file')invalid=true;
    write=pipeline(file,createWriteStream(path,{flags:'wx',mode:0o600})).then(()=>{
      tooLarge=file.truncated||file.bytesRead>MAX_DATABASE_UPLOAD_BYTES;
      empty=!file.bytesRead;
    }).catch(()=>{
      invalid=true;
      parser.destroy(new DatabaseRestoreError('Could not stage the backup. Check available disk space.',500));
    });
  });
  try{
    await pipeline(Readable.fromWeb(request.body as import('node:stream/web').ReadableStream<Uint8Array>),parser);
    await write;
  }catch(error){
    if(error instanceof DatabaseRestoreError)throw error;
    throw new DatabaseRestoreError('Backup upload was interrupted or invalid.');
  }
  if(tooLarge)throw new DatabaseRestoreError(`Backup exceeds ${RESTORE_LIMIT_MB} MB.`,413);
  if(invalid||empty)throw new DatabaseRestoreError('Choose one non-empty backup file.');
  if(fields.get('confirmation')!=='RESTORE')throw new DatabaseRestoreError('Type RESTORE to confirm database replacement');
  return fields;
}

// Spool JSON rows in input order without retaining the full decoded export.
// Nothing in the file supplies SQL identifiers or executable schema.
export async function stageJson(path:string,stage:Database.Database):Promise<SnapshotRows>{
  stage.exec(`CREATE TABLE rows(kind TEXT, data TEXT);
    CREATE INDEX row_order ON rows(kind);
    BEGIN`);
  const insert=stage.prepare('INSERT INTO rows VALUES(?,?)');
  const parser=new JSONParser({paths:['$.tables.*.*','$'],keepStack:true,stringBufferSize:65536});
  const tables=new Set<string>(SNAPSHOT_TABLES);
  let complete=false,legacyOrder=false,lastString='';
  const keys:Set<string>[]=[];
  parser.onToken=({token,value})=>{
    // Only the table values are arrays. Reject duplicate object keys before
    // the parser can replace metadata or append another same-named table.
    if(token===TokenType.LEFT_BRACE||token===TokenType.LEFT_BRACKET){
      if(keys.length>=4 || (keys.length===2)!==(token===TokenType.LEFT_BRACKET))
        throw Error('Unexpected backup structure');
      keys.push(new Set());
    }else if(token===TokenType.RIGHT_BRACE||token===TokenType.RIGHT_BRACKET)keys.pop();
    else if(token===TokenType.STRING)lastString=String(value);
    else if(token===TokenType.COLON){
      const current=keys.at(-1);
      if(!current||current.has(lastString)||current.size>=64||lastString.length>128)
        throw Error('Invalid or duplicate backup key');
      current.add(lastString);
    }else if(token===TokenType.NUMBER&&!Number.isFinite(value))throw Error('Invalid number');
  };
  parser.onValue=({value,parent,stack})=>{
    if(!stack.length){
      const header=z.object({version:z.literal(4),exportedAt:z.string().datetime(),
        tables:z.record(z.string(),z.array(z.never()))}).strict().parse(value);
      for(const key of Object.keys(header.tables))if(!tables.delete(key))throw Error('Unexpected table');
      if(tables.size && !(tables.size===3&&['chores','chore_assignees','chore_occurrences'].every(t=>tables.has(t))))
        throw Error('Missing tables');
      complete=true;
      return;
    }
    const table=String(stack[2].key);
    if(!tables.has(table)||!Array.isArray(parent)||!value||typeof value!=='object'||Array.isArray(value))
      throw Error('Invalid backup row');
    if(table==='task_projects'&&!Object.hasOwn(value,'position'))legacyOrder=true;
    if(table==='projects'&&!Object.hasOwn(value,'completed_at'))value.completed_at=null;
    if(table==='tasks'&&!Object.hasOwn(value,'creator_id'))value.creator_id=null;
    insert.run(table,JSON.stringify(value));
    parent.length=0;
  };
  for await(const chunk of createReadStream(path))parser.write(chunk);
  if(!parser.isEnded)parser.end();
  if(!complete)throw Error('Incomplete backup');
  if(legacyOrder)stage.exec(`
    CREATE TEMP TABLE task_dates AS SELECT json_extract(data,'$.id') id,json_extract(data,'$.created_at') created
      FROM rows WHERE kind='tasks';
    CREATE INDEX task_dates_id ON task_dates(id);
    WITH ordered AS MATERIALIZED (
      SELECT r.rowid id,row_number() OVER(PARTITION BY json_extract(r.data,'$.project_id') ORDER BY t.created DESC,t.id DESC)-1 pos
      FROM rows r LEFT JOIN task_dates t ON t.id=json_extract(r.data,'$.task_id') WHERE r.kind='task_projects'
    )
    UPDATE rows SET data=json_insert(data,'$.position',ordered.pos) FROM ordered WHERE rows.rowid=ordered.id;`);
  stage.exec('COMMIT');
  const select=stage.prepare('SELECT data FROM rows WHERE kind=? ORDER BY rowid').pluck();
  return function*(table){
    for(const json of select.iterate(table))yield JSON.parse(json as string);
  };
}
