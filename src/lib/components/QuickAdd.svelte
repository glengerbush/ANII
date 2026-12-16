<script lang="ts">
  import { browser } from '$app/environment';
  import { enhance } from '$app/forms';
  import { invalidateAll } from '$app/navigation';
  import { onMount, untrack } from 'svelte';
  import type { SubmitFunction } from '@sveltejs/kit';

  type Props={initialTitle?:string;error?:string} & (
    {project:true;profileId?:never;date?:never} | {project?:false;profileId:number;date:string}
  );
  let {project=false,profileId,date,initialTitle='',error=''}:Props=$props();
  const field=$derived(project?'name':'title');
  const inputId=$derived(project?'project-name':'quick-title');
  let confirmation=$state('');
  // Initial server value only: subsequent loader refreshes must not replace an unsaved draft.
  const serverTitle=untrack(()=>initialTitle);
  // Render rejected titles without JS; on hydration adopt the actual input (including early typing).
  let title=$state<string|undefined>(browser?undefined:serverTitle);
  let ready=$state(false),saving=$state(false),feedback=$state<string|null>(null);
  // A draft belongs to this tab, even if another window changes the selected profile.
  const draftKey=$derived(project?'anii:new-project':'anii:quick-add');
  function keepDraft(title:string){
    try{if(title)sessionStorage.setItem(draftKey,title);else sessionStorage.removeItem(draftKey);}catch{/* Keep the field usable when storage is unavailable. */}
  }
  onMount(()=>{
    // Preserve text entered before hydration; server-returned drafts take precedence over storage.
    try{if(!title)title=sessionStorage.getItem(draftKey)??'';}catch{/* Storage is optional. */}
    keepDraft(title??'');ready=true;
  });
  const save:SubmitFunction=({formData,cancel})=>{
    if(saving){cancel();return;}
    saving=true;feedback='';confirmation='';keepDraft(String(formData.get(field)??''));
    return async({result,update})=>{
      try{
        if(result.type==='success'&&result.data?.success===true){
          title='';keepDraft('');
          try{await update({reset:false});if(project)confirmation='Created “'+String(formData.get(field)).trim()+'”.';}
          catch{feedback=(project?'Project':'Task')+' saved, but the list could not refresh. Reload to see it.';}
        }else if(result.type==='failure'){
          feedback=String(result.data?.error??'Could not save. Try again.');
          if(project)return;
          await update({reset:false});
          // Refresh stale date/profile context without throwing away the draft or retrying automatically.
          try{await invalidateAll();}catch{/* Leave the failure and draft visible while offline. */}
        }else{
          feedback=project?'Could not confirm creation. Check your projects before retrying.':'Could not confirm that your task was saved. Your text is kept here. Check your connection and queue before retrying.';
        }
      }finally{saving=false;}
    };
  };
</script>

<form method="POST" action={project?'?/create':'?/quickAdd'} use:enhance={save} class="quick-add" class:command-quick-add={!project} aria-busy={saving}>
  {#if !project}
    <input type="hidden" name="profileId" value={profileId}>
    <input type="hidden" name="planDate" value={date}>
  {/if}
  <label for={inputId}>{project?'New project':'Quick add'}</label>
  <input id={inputId} name={field} required bind:value={title} readonly={saving} placeholder={project?'Project name':'Capture a task for today'} oninput={(event)=>{confirmation='';keepDraft(event.currentTarget.value);}} aria-describedby={(feedback??error)?'quick-add-feedback':undefined}>
  <button disabled={(!project&&!ready)||saving}>{project?(saving?'Creating…':'Create'):(saving?'Adding…':'Add task')}</button>
  {#if !project}<noscript><button>Add task</button></noscript>{/if}
  {#if feedback??error}<p id="quick-add-feedback" class="notice error" role="alert">{feedback??error}</p>{/if}
  {#if confirmation}<p role="status">{confirmation}</p>{/if}
</form>

<style>
  .quick-add p { grid-column: 1/-1; margin: 0; overflow-wrap: anywhere; }
</style>
