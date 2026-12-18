<script module lang="ts">
  import { SvelteMap } from 'svelte/reactivity';

  type AddDraft = {
    title: string | undefined;
    author?: number;
    saving: boolean;
    feedback: string | null;
    confirmation: string;
  };
  // Client-only. A navigation can remount the same form before its request
  // finishes. Share the lock and the result until ownership returns to the form.
  const inFlight = new SvelteMap<string, AddDraft>();
</script>

<script lang="ts">
  import { readQuickAdd, storeQuickAdd } from '$lib/quick-add-draft';
  import { browser } from '$app/environment';
  import { page } from '$app/state';
  import { enhance } from '$app/forms';
  import { getTaskSaves } from '$lib/task-save-context';
  import { invalidateAll } from '$app/navigation';
  import { onMount, untrack } from 'svelte';
  import type { SubmitFunction } from '@sveltejs/kit';

  const taskSaves=getTaskSaves();
  type Props={initialTitle?:string;error?:string;project?:boolean;backlog?:boolean;
    parent?:{id:number;key?:string;name:string};date?:string};
  let {project=false,backlog=false,parent,date,initialTitle='',error=''}:Props=$props();
  const profileId=$derived(page.data.activeProfile.id);
  const now=$derived(!project&&!backlog&&!parent);
  const field=$derived(project?'name':'title');
  const inputId=$derived(project?'project-name':parent?'project-task-title':backlog?'backlog-title':'quick-title');
  // Initial server value only: subsequent loader refreshes must not replace an unsaved draft.
  const serverTitle=untrack(()=>initialTitle);
  // Render rejected titles without JS; on hydration adopt the actual input (including early typing).
  let draft=$state<AddDraft>({title:browser?undefined:serverTitle,saving:false,feedback:null,confirmation:''});
  let ready=$state(false);
  // A draft belongs to this tab, even if another window changes the selected profile.
  const draftKey=$derived(['anii:add',page.data.planId,inputId,parent?.key??parent?.id??''].join(':'));
  // Earlier server renders used the numeric Project ID. A temporary ID could
  // belong to another Project, so only recover confirmed IDs in this plan.
  const legacyKey=$derived(parent?.key && parent.id>0 && parent.id<1_000_000_000
    ? ['anii:add',page.data.planId,inputId,parent.id].join(':') : undefined);
  const switched=$derived(!project && draft.author!==undefined && draft.author!==profileId);
  function keepDraft(title:string){
    draft.author=title?(draft.author??profileId):undefined;
    return storeQuickAdd(draftKey,legacyKey,title,draft.author);
  }
  onMount(()=>{
    const pending=inFlight.get(draftKey);
    if(pending){draft=pending;ready=true;return;}
    // Preserve text entered before hydration; server-returned drafts take precedence over storage.
    if(!draft.title){
      const stored=readQuickAdd(draftKey,legacyKey);
      draft.title=stored?.title??'';
      draft.author=stored?.author;
    }
    // An unreadable draft is not an explicit clear. Only migrate known text.
    if(draft.title)keepDraft(draft.title);
    ready=true;
  });
  const save:SubmitFunction=async({formData,formElement,cancel})=>{
    const key=draftKey;
    const legacy=legacyKey;
    if(inFlight.has(key)){cancel();return;}
    // A peer tab can refresh this page between typing and pressing Enter.
    // Require a fresh submission after showing who will create the Task.
    if(switched){
      cancel();
      draft.feedback='Your profile changed. Submit again to add as '+page.data.activeProfile.name+'.';
      draft.author=profileId;keepDraft(String(formData.get(field)??''));
      return;
    }
    inFlight.set(key,draft);
    draft.saving=true;draft.feedback='';draft.confirmation='';
    const retire=keepDraft(String(formData.get(field)??''));
    // Lock this exact submission before a Task save can refresh the page.
    if(taskSaves.pending && (!await taskSaves.flush() || !formElement.isConnected)){
      cancel();draft.saving=false;inFlight.delete(key);
      draft.feedback='Save your task edits and try adding again.';
      return;
    }
    return async({result,update})=>{
      try{
        if(result.type==='success'&&result.data?.success===true){
          draft.title='';draft.author=undefined;
          retire();
          try{await update({reset:false});if(project)draft.confirmation='Created “'+String(formData.get(field)).trim()+'”.';}
          catch{draft.feedback=(project?'Project':'Task')+' saved, but the list could not refresh. Reload to see it.';}
        }else if(result.type==='failure'){
          draft.feedback=String(result.data?.error??'Could not save. Try again.');
          if(project)return;
          if(result.data?.profileChanged){
            draft.author=undefined;
            storeQuickAdd(key,legacy,draft.title??'');
          }
          await update({reset:false});
          // Refresh stale date/profile context without throwing away the draft or retrying automatically.
          try{await invalidateAll();}catch{/* Leave the failure and draft visible while offline. */}
        }else{
          draft.feedback=project?'Could not confirm creation. Check your projects before retrying.':'Could not confirm that your task was saved. Your text is kept here. Check your connection and queue before retrying.';
        }
      }finally{draft.saving=false;inFlight.delete(key);}
    };
  };
</script>

<form method="POST" data-flush-task-saves action={now?'?/quickAdd':'?/create'} use:enhance={save} class="quick-add" class:command-quick-add={now} aria-busy={draft.saving}>
  <input type="hidden" name="planId" value={page.data.planId}>
  <input type="hidden" name="profileId" value={profileId}>
  {#if now}<input type="hidden" name="planDate" value={date}>{/if}
  <label for={inputId}>{project?'New project':parent?'Add to '+parent.name:backlog?'Add to backlog':'Quick add'}</label>
  <input id={inputId} name={field} required bind:value={draft.title} readonly={draft.saving} placeholder={project?'Project name':now?'Capture a task for today':'New task'} oninput={(event)=>{draft.confirmation='';keepDraft(event.currentTarget.value);}} aria-describedby={(draft.feedback??error)?'quick-add-feedback':undefined}>
  <button disabled={(!project&&!ready)||draft.saving}>{project?(draft.saving?'Creating…':'Create'):(draft.saving?'Adding…':backlog?'Add':'Add task')}</button>
  {#if !project}<noscript><button>Add task</button></noscript>{/if}
  {#if draft.feedback??error}<p id="quick-add-feedback" class="notice error" role="alert">{draft.feedback??error}</p>{/if}
  {#if draft.confirmation}<p role="status">{draft.confirmation}</p>{/if}
</form>

<style>
  .quick-add p { grid-column: 1/-1; margin: 0; overflow-wrap: anywhere; }
</style>
