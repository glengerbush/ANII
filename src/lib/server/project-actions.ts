import { fail, redirect, type Action } from '@sveltejs/kit';
import { projectIntent, type ProjectAction } from '$lib/domain/project-intent';
import { singleValueForm } from '$lib/domain/form-fields';
import { checkFormPlan } from './form-actions';
import { createProject, deleteProject, renameProject, setProjectCompleted } from './repository';

export function projectAction(view: 'projects' | 'project', action: ProjectAction): Action {
  return async ({ request, params }) => {
    const data = await request.formData();
    try {
      checkFormPlan(data);
      const intent = projectIntent(view, action, singleValueForm(data), params?.id);
      if (!intent) throw Error('Unsupported project action.');
      switch (intent.action) {
        case 'create': createProject(intent.name); break;
        case 'rename': renameProject(intent.id, intent.name, undefined, intent.baseName); break;
        case 'complete': setProjectCompleted(intent.id, intent.completed, undefined, undefined, intent.stateVersion); break;
        case 'delete': deleteProject(intent.id, undefined, intent); break;
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'Could not save the project.';
      const error = message.includes('UNIQUE constraint failed: projects.name')
        ? 'A project with that name already exists. Check completed projects too.' : message;
      return fail(400, action === 'create' ? { error, projectName: String(data.get('name') ?? '') } : { error });
    }
    if (view === 'project' && action === 'delete') redirect(303, '/projects');
    return { success: true };
  };
}
