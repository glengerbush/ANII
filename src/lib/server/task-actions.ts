import { singleValueForm } from '../domain/form-fields';
import { ProfileChangedError } from '$lib/domain/plan-identity';
import { fail, type Action } from '@sveltejs/kit';
import { PROFILE_COOKIE } from './profiles';
import { executeTask, taskOperations, type TaskViewName } from './task-operations';

/** Web adapter: progressive redirects remain the page's responsibility. */
export function taskActions<V extends TaskViewName>(view:V):Record<keyof typeof taskOperations[V],Action> {
  return Object.fromEntries(Object.entries(taskOperations[view]).map(([name,operation])=>[name,async({request,cookies,params}:Parameters<Action>[0])=>{
    let quickAddTitle:string|undefined;
    try {
      const form=await request.formData();
      if(['quickAdd','create','createInProject'].includes(operation))quickAddTitle=String(form.get('title')??'');
      const fields=singleValueForm(form);
      const selected=cookies?.get(PROFILE_COOKIE);
      return executeTask(operation,fields,{profileId:selected===undefined?undefined:Number(selected),projectId:view==='project'?Number(params?.id):undefined});
    } catch (error) {return fail(400,{error:error instanceof Error?error.message:'Operation failed',...(quickAddTitle!==undefined?{quickAddTitle}:{}),...(error instanceof ProfileChangedError?{profileChanged:true}:{})});}
  }])) as unknown as Record<keyof typeof taskOperations[V],Action>;
}
