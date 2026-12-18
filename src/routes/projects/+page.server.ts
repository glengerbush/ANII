import { recentProjectsFirst } from '$lib/domain/project-history';
import { projectAction } from '$lib/server/project-actions';
import { redirectAfterSave } from '$lib/server/form-actions';
import { listProjects } from '$lib/server/repository';
export const load=({url})=>{const projects=listProjects();return {projects:projects.filter(p=>p.state==='active'),completedProjects:projects.filter(p=>p.state==='archived').sort(recentProjectsFirst),showCompleted:url?.searchParams.get('showCompleted')==='1'};};
export const actions=redirectAfterSave({
  create: projectAction('projects', 'create'),
  rename: projectAction('projects', 'rename'),
  delete: projectAction('projects', 'delete'),
});
