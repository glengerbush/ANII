import { error } from '@sveltejs/kit';
import { calendarProfile, calendarRange, validDate } from '$lib/calendar';
import { activeProfileId } from '$lib/server/profiles';
import { getBacklog, getProfile, getScheduledTasks, today } from '$lib/server/repository';
import { taskActions } from '$lib/server/task-actions';
import { redirectAfterSave } from '$lib/server/form-actions';

export const load=({url,cookies})=>{
  const profileId=activeProfileId(cookies);const date=today();
  const view=url.searchParams.get('view')==='week'?'week':'month';
  const anchor=url.searchParams.get('date')??date;
  if(!validDate(anchor))error(400,'Choose a valid calendar date.');
  const requested=url.searchParams.get('profile');
  if(requested!==null && requested!=='all' && (!Number.isSafeInteger(Number(requested)) || Number(requested)<1))
    error(400,'Choose an existing user or Everyone.');
  const selectedProfile=calendarProfile(requested,profileId,id=>!!getProfile(id));
  const filter=selectedProfile==='all'?null:Number(selectedProfile);
  const range=calendarRange(anchor,view);
  return {date,view,anchor,...range,selectedProfile,tasks:getScheduledTasks(range.rangeStart,range.rangeEnd,filter),searchTasks:getBacklog()};
};
export const actions=redirectAfterSave(taskActions('calendar'));
