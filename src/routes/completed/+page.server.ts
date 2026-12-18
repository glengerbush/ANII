import { historyDates } from '$lib/calendar';
import { filterId, historyFilters } from '$lib/domain/task-search';
import { taskMetadata } from '$lib/server/task-reads';
import { error } from '@sveltejs/kit';
import { redirectAfterSave } from '$lib/server/form-actions';
import { activeProfileId } from '$lib/server/profiles';
import { getBacklog, getCompletedHistory, listProjects, today } from '$lib/server/repository';
import { taskActions } from '$lib/server/task-actions';

export const load=({url,cookies})=>{
  const profileId=activeProfileId(cookies);const activeDate=today();
  const query=Object.fromEntries(url.searchParams);
  const dates=historyDates(query.date??activeDate);
  if(!dates)error(400,'Choose a valid completed day.');
  const mode=query.mode==='all'?'all':'day';
  if(query.project && !filterId(query.project))error(400,'Choose a valid project.');
  const projects=listProjects();
  const filters=historyFilters(query, projects.map(p=>p.id));
  const tasks=getCompletedHistory(mode==='all'?filters:{date:dates.date},undefined,profileId);
  return {mode,...dates,activeDate,calendarDate:activeDate,tasks,filters,projects,allTasks:[...getBacklog(),...getBacklog({state:'completed'})],taskMeta:taskMetadata(tasks)};
};

export const actions=redirectAfterSave(taskActions('completed'));
