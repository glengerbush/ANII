import { savePreferences } from '$lib/server/preferences';
import { checkFormPlan, redirectAfterSave } from '$lib/server/form-actions';
import { fail } from '@sveltejs/kit';
import { backupDatabase, backupHealth } from '$lib/server/db';
import { DatabaseRestoreError, restoreUpload } from '$lib/server/database-restore';
import { createProfile, renameProfile, deleteProfile, getSettings, saveSettings } from '$lib/server/repository';
import { activeProfileId, selectProfile } from '$lib/server/profiles';
import { checkAiConnection } from '$lib/server/ai';
const error=(e:unknown)=>fail(e instanceof DatabaseRestoreError?e.status:400,{error:e instanceof Error?e.message:'Operation failed'});
export const load=async()=>{const settings=getSettings();return {settings,backupHealth:backupHealth(),aiConnection:await checkAiConnection(settings.ai_url)};};
export const actions=redirectAfterSave({
  createProfile:async({request})=>{const d=await request.formData();try{checkFormPlan(d);createProfile(String(d.get('name')??''));return {profileCreated:true}}catch(e){return error(e)}},
  renameProfile:async({request})=>{const d=await request.formData();try{checkFormPlan(d);const name=renameProfile(Number(d.get('profileId')),String(d.get('name')??''));return {profileRenamed:name}}catch(e){return error(e)}},
  deleteProfile:async({request,cookies})=>{const d=await request.formData();try{checkFormPlan(d);const id=Number(d.get('profileId'));const active=activeProfileId(cookies);const result=deleteProfile(id,String(d.get('confirmation')??''));if(active===id)selectProfile(cookies,result.fallbackId);return {profileDeleted:result.name}}catch(e){return error(e)}},
  save:async({request})=>{
    try{
      const form=await request.formData();
      checkFormPlan(form);
      await savePreferences(form);
      return {saved:true};
    }catch(e){return error(e);}
  },
  appearance:async({request})=>{
    const d=await request.formData();
    try{
      checkFormPlan(d);
      const values:Record<string,string>={};
      if(d.has('theme'))values.theme=String(d.get('theme'));
      if(d.has('focusLayout'))values.focus_layout=String(d.get('focusLayout'));
      if(!Object.keys(values).length)throw new Error('Choose an appearance setting');
      saveSettings(values);return {appearanceSaved:true};
    }catch(e){return error(e)}
  },
  testAi:async({request})=>{const d=await request.formData();try{return {connection:await checkAiConnection(String(d.get('aiUrl')??''))};}catch(e){return error(e)}},
  backup:async()=>{try{const path=await backupDatabase();return {backedUp:Boolean(path)}}catch(e){return error(e)}},
  import:async({request})=>{
    try{
      const result=await restoreUpload(request,'json');
      return {imported:true,recoveryBackupName:result.recoveryBackupName,restoreWarning:result.warning};
    }catch(e){return error(e);}
  },
  restoreDatabase:async({request})=>{
    try{
      const result=await restoreUpload(request,'sqlite');
      return {databaseRestored:true,recoveryBackupName:result.recoveryBackupName,restoreWarning:result.warning};
    }catch(e){return error(e);}
  }
}, ['testAi']);
