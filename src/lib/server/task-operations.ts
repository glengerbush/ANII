import {checkPlan, checkSchedule, checkTask, ProfileChangedError} from '$lib/domain/plan-identity';
import {compareTaskEdit, taskDelta, taskUpdate} from '$lib/domain/task-edit';
import { taskValues } from '../domain/form-fields';
import { placementMoves } from './task-reads';
import { projectMoves, publicKey, taskStateVersion } from './db/sync-migration';
import { database } from './db';
import {
  addDependency, addTaskProject, addToPlan, assertCurrentDate, assignTask, createAndPlan,
  createProjectForTask, createTask, DEFAULT_PROFILE_ID, deleteTask, fallbackProfileId, getProfile,
  currentPlanId, getTask, moveBacklog, movePlan, moveProjectTask, removeDependency, removeFromPlan,
  removeTaskProject, reorderPlan, replaceDependency, setTaskState, today, unscheduleTask,
  updateTask, type Sqlite
} from './repository';

import { checkCompletion, checkMove, taskIntent, type TaskFields, type TaskOperation } from '../domain/task-intent';
export { taskOperation, taskOperations, type TaskFields, type TaskOperation, type TaskViewName } from '../domain/task-intent';
export type TaskContext = { profileId?: number; projectId?: number };
export type TaskResult = { success: true; plannedTaskId?: number; project?: { id:number; name:string } };
/** Owns Task input validation and orchestration; adapters only decode/encode transport.
 * Planning retains ownership of Schedule, placement, daily visibility and Completion.
 */
export function executeTask(operation:TaskOperation, fields:TaskFields, context:TaskContext={}, db:Sqlite=database.sqlite):TaskResult {
  const input = taskValues(fields);
  const has = (key:string) => Object.hasOwn(input,key);
  const value = (key:string):string|undefined => input[key];
  const text = (key:string) => value(key) ?? '';
  const number = (key:string) => Number(value(key) ?? null);
  let validatedProfile:number|undefined;
  const profile = () => {
    if(validatedProfile!==undefined)return validatedProfile;
    const selected = context.profileId;
    const active = Number.isInteger(selected) && getProfile(selected!,db) ? selected! : fallbackProfileId(db);
    const id = Number(value('profileId') ?? selected ?? DEFAULT_PROFILE_ID);
    if (!Number.isSafeInteger(id) || !getProfile(id,db) || id !== active) throw new ProfileChangedError();
    validatedProfile=id;
    return id;
  };
  const date = (required=false) => assertCurrentDate(required ? text('planDate') : value('planDate'),db);
  const id = (key:string,message='Choose a task.') => {
    const result=number(key);
    if (!Number.isSafeInteger(result) || result<1) throw new Error(message);
    return result;
  };
  const project = () => {
    if (!Number.isSafeInteger(context.projectId) || context.projectId!<1) throw new Error('Project not found');
    return context.projectId!;
  };
  if (has('profileId')) profile();
  if (has('actorKey') && value('actorKey') !== publicKey(db,'profiles',profile())) throw new ProfileChangedError();
  if (has('planId')) checkPlan(value('planId'),currentPlanId(db));
  const intent = taskIntent(operation, input);
  if (intent.taskId !== undefined) input[intent.idField] = intent.taskId;
  if (has('taskKey')) {
    checkTask(value('taskKey'),publicKey(db,'tasks',id(intent.idField)));
  }
  switch (operation) {
    case 'edit': {
      const taskId = id('id','Invalid task');
      db.transaction(()=>{
        const current = getTask(taskId,db);
        if (!current || current.state==='dropped') throw Error('Task not found');
        const delta=taskDelta({
          title:text('title'),details:value('details'),duration:value('duration'),dueAt:value('dueAt'),
          remainingHours:value('remainingHours'),leadTimeDays:value('leadTimeDays'),editBase:value('editBase')
        }, current);
        if (!delta) return;
        const decision=compareTaskEdit(current,delta.base,delta.changes);
        if (decision==='unchanged') return;
        if (decision!=='apply') throw Error('This task changed on another device. Review the latest values before saving.');
        updateTask(taskId,taskUpdate(delta.changes),db);
      }).immediate();
      break;
    }
    case 'state':
    case 'deleteTask': {
      const taskId = id('id','Invalid task');
      db.transaction(() => {
        const current = db.prepare(`SELECT ${taskStateVersion} FROM tasks t WHERE t.id=?`).pluck().get(taskId);
        if (current === undefined) throw Error('Task not found');
        checkCompletion(value('stateVersion'), Number(current));
        if (operation === 'deleteTask') deleteTask(taskId, db);
        else {
          const actor = profile();
          date();
          setTaskState(taskId, intent.completed ? 'completed' : 'open', db, actor);
        }
      }).immediate();
      break;
    }
    case 'dependency': {
      const taskId=id('taskId','Choose a task for this dependency.'), prerequisite=id('prerequisiteId','Choose a task for this dependency.');
      if (has('previousPrerequisiteId')) replaceDependency(taskId,number('previousPrerequisiteId'),prerequisite,db);
      else addDependency(taskId,prerequisite,db);
      break;
    }
    case 'removeDependency': removeDependency(number('taskId'),number('prerequisiteId'),db);break;
    case 'addProject': addTaskProject(number('taskId'),number('projectId'),db);break;
    case 'removeProject': removeTaskProject(number('taskId'),number('projectId'),db);break;
    case 'createProjectTag': {
      const name=text('projectName').trim(), projectId=createProjectForTask(number('taskId'),name,db);
      return {success:true,project:{id:projectId,name}};
    }
    case 'create': createTask({title:text('title')},db,profile());break;
    case 'createInProject': createTask({title:text('title'),projectIds:[project()]},db,profile());break;
    case 'quickAdd': {const actor=profile();date();createAndPlan(text('title'),undefined,db,actor);break;}
    case 'unschedule':
    case 'schedule': {
      profile();date();const taskId=id('taskId'), raw=value('assigneeId');
      db.transaction(()=>{
        if(has('scheduleBase'))checkSchedule(value('scheduleBase'),getTask(taskId,db));
        if(operation==='unschedule')return unscheduleTask(taskId,db);
        if(raw==='none')return assignTask(taskId,'none',undefined,db);
        assignTask(taskId,raw==='everyone'?null:Number(raw),has('startDate')?(text('startDate')||today(db)):undefined,db);
      }).immediate();
      break;
    }
    case 'plan': {
      const actor=profile(), day=date();
      const taskId=id('taskId','Choose one task to update in Now.'), task=getTask(taskId,db);
      if (!task || task.state!=='open') throw new Error('This task is no longer available. Refresh and try again.');
      if (!intent.queued) removeFromPlan(taskId,day,db,actor);else addToPlan(taskId,day,undefined,db,actor);
      return {success:true,plannedTaskId:taskId};
    }
    case 'remove': {const actor=profile();removeFromPlan(number('id'),date(),db,actor);break;}
    case 'section':
    case 'reorder':
    case 'moveNow':
    case 'moveProject':
    case 'moveBacklog': {
      const taskId=id(intent.idField,'Choose valid tasks to reorder.');
      const owner=operation==='moveProject'?project():profile();
      const edge=text('edge') as 'before'|'after';
      db.transaction(()=>{
        const version=Number(db.prepare(operation==='moveProject'
          ? `SELECT ${projectMoves} FROM task_projects t WHERE project_id=? AND task_id=?`
          : `SELECT ${placementMoves} FROM task_placements t WHERE profile_id=? AND task_id=?`)
          .pluck().get(owner,taskId) ?? 0);
        checkMove(intent.moveVersion, version);
        if (operation==='moveBacklog'||operation==='moveProject') {
          const anchorId=id('anchorId','Choose valid tasks to reorder.');
          if(operation==='moveProject')moveProjectTask(owner,taskId,anchorId,edge,db);
          else moveBacklog(taskId,anchorId,edge,text('group') as 'queued'|'unqueued',date(true),db,owner);
        } else if (operation==='reorder') {
          reorderPlan(taskId,text('direction') as 'up'|'down',date(),db,owner);
        } else {
          const target=operation==='section' ? Number.MAX_SAFE_INTEGER :
            has('anchorId') ? {anchorId:id('anchorId'),edge} : number('position');
          movePlan(taskId,text('section') as 'focus'|'also',target,date(),db,owner);
        }
      }).immediate();
      break;
    }
    default: {const unreachable:never=operation;throw new Error(`Unknown task operation: ${unreachable}`);}
  }
  return {success:true};
}
