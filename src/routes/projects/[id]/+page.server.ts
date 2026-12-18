import { taskMetadata } from '$lib/server/task-reads';
import { projectAction } from '$lib/server/project-actions';
import { redirectAfterSave } from '$lib/server/form-actions';
import { error as httpError } from '@sveltejs/kit';
import { getBacklog, getProject, getProjectTasks, withQueueOwners, getNow, listProjects, today } from '$lib/server/repository';
import { taskActions } from '$lib/server/task-actions';
import { activeProfileId } from '$lib/server/profiles';

function projectId(params:Record<string,string>){const id=Number(params.id);if(!Number.isInteger(id)||id<=0)httpError(404,'Project not found');return id;}

export const load=({params,cookies})=>{
  const id=projectId(params);const project=getProject(id);if(!project)httpError(404,'Project not found');
  const profileId=activeProfileId(cookies);const date=today();
  const tasks=withQueueOwners(getProjectTasks(id),profileId,date);
  return {date,calendarDate:today(),plannedTaskIds:getNow(date,undefined,profileId).map(task=>task.id),project,tasks,projects:listProjects(),allTasks:[...getBacklog(),...getBacklog({state:'completed'})],taskMeta:taskMetadata(tasks)};
};

export const actions=redirectAfterSave({
  ...taskActions('project'),
  complete: projectAction('project', 'complete'),
  rename: projectAction('project', 'rename'),
  delete: projectAction('project', 'delete'),
});
