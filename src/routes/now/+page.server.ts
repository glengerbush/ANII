import { taskMetadata } from '$lib/server/task-reads';
import { Chores } from '$lib/server/chores';
import { choreOccurrenceActions } from '$lib/server/chore-actions';
import { nowWarnings } from '$lib/domain/now-warnings';
import { getSettings, getBacklog, getNow, getCompletedNow, listProjects, today } from '$lib/server/repository';

import { checkFormPlan, redirectAfterSave } from '$lib/server/form-actions';
import { fail } from '@sveltejs/kit';

import { applyReviewedChoice, checkNow } from '$lib/server/plan-check';
import { activeProfileId, mutationProfileId } from '$lib/server/profiles';
import { taskActions } from '$lib/server/task-actions';

const error=(e:unknown)=>fail(400,{error:e instanceof Error?e.message:'Operation failed'});
export const load=({cookies,url})=>{
  const profileId=activeProfileId(cookies);const date=today();const tasks=getNow(date,undefined,profileId);const completedTasks=getCompletedNow(date,undefined,profileId);
  return {dueChores:new Chores().due(profileId,date),date,calendarDate:date,tasks,completedTasks,showCompleted:url?.searchParams.get('showCompleted')==='1',...nowWarnings(tasks,date,Number(getSettings().daily_capacity_minutes??480)),allTasks:[...getBacklog(),...getBacklog({state:'completed'})],projects:listProjects(),taskMeta:taskMetadata([...tasks,...completedTasks])};
};
export const actions=redirectAfterSave({
  ...choreOccurrenceActions,
  ...taskActions('now'),
  sanity:async({request,cookies})=>{
    const d=await request.formData();let profileId:number;try{checkFormPlan(d);profileId=mutationProfileId(cookies,d);}catch(e){return error(e);}
    const date=today();
    if(d.has('planDate') && d.get('planDate')!==date)return error(Error('Your day changed. Run Check plan again.'));
    return checkNow(profileId,date);
  },
  concern:async({request,cookies})=>{
    const form=await request.formData();
    try {
      return applyReviewedChoice(mutationProfileId(cookies,form),form);
    }catch(e){return error(e);}
  }
}, ['sanity']);
