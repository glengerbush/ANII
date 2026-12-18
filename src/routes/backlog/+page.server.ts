import { backlogFilters } from '$lib/domain/task-search';
import { taskMetadata } from '$lib/server/task-reads';
import { getOrderedBacklog, today, getBacklog, getNow, listProfiles, listProjects } from '$lib/server/repository';

import { redirectAfterSave } from '$lib/server/form-actions';

import { activeProfileId } from '$lib/server/profiles';
import { taskActions } from '$lib/server/task-actions';
export const load=({url,cookies})=>{
  const profileId=activeProfileId(cookies);const date=today();
  const query=Object.fromEntries(url.searchParams);
  const projects=listProjects();
  const filters=backlogFilters(query,listProfiles().map(p=>p.id),projects.map(p=>p.id));
  const tasks=getOrderedBacklog(filters,undefined,profileId,date);
  const completedTasks=getBacklog({...filters,state:'completed'});
  return {date,calendarDate:today(),plannedTaskIds:getNow(date,undefined,profileId).map(task=>task.id),tasks,completedTasks,showCompleted:url.searchParams.get('showCompleted')==='1'||query.state==='completed',allTasks:[...getBacklog(),...getBacklog({state:'completed'})],projects,taskMeta:taskMetadata([...tasks,...completedTasks]),filters};
};
export const actions=redirectAfterSave(taskActions('backlog'));
