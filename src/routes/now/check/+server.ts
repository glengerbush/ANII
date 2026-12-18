import { checkFormPlan } from '$lib/server/form-actions';
import { json } from '@sveltejs/kit';
import { aiResponse } from '$lib/server/ai-response';
import { checkNow } from '$lib/server/plan-check';
import { mutationProfileId } from '$lib/server/profiles';
import { today } from '$lib/server/repository';
export async function POST({request,cookies}){
  const form=await request.formData();let profileId:number;
  try{checkFormPlan(form);profileId=mutationProfileId(cookies,form);}catch(error){return json({error:error instanceof Error?error.message:'Profile changed'},{status:400});}
  const date=today();
  if(form.get('planDate')!==date)return json({error:'The day changed. Reload Now and check this plan again.'},{status:409});
  return aiResponse(async(emit,signal)=>{
    emit({type:'done',result:await checkNow(profileId,date,emit,signal)});
  });
}
