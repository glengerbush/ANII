<script lang="ts">
  import { browser } from '$app/environment';
  import { enhance } from '$app/forms';
  import { invalidateAll } from '$app/navigation';
  import { onMount, untrack } from 'svelte';
  import type { SubmitFunction } from '@sveltejs/kit';

  let {profileId,date,initialTitle='',error=''}:{profileId:number;date:string;initialTitle?:string;error?:string}=$props();
  // Initial server value only: subsequent loader refreshes must not replace an unsaved draft.
  const serverTitle=untrack(()=>initialTitle);
  // Render rejected titles without JS; on hydration adopt the actual input (including early typing).
  let title=$state<string|undefined>(browser?undefined:serverTitle);
  let ready=$state(false),saving=$state(false),feedback=$state<string|null>(null);
  // A draft belongs to this tab, even if another window changes the selected profile.
  const draftKey='anii:quick-add';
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
    saving=true;feedback='';keepDraft(String(formData.get('title')??''));
    return async({result,update})=>{
      try{
        if(result.type==='success'&&result.data?.success===true){
          title='';keepDraft('');
          try{await update({reset:false});}
          catch{feedback='Task saved, but the list could not refresh. Reload to see it.';}
        }else if(result.type==='failure'){
          feedback=String(result.data?.error??'Could not save your task. Try again.');
          await update({reset:false});
          // Refresh stale date/profile context without throwing away the draft or retrying automatically.
          try{await invalidateAll();}catch{/* Leave the failure and draft visible while offline. */}
        }else{
          feedback='Could not confirm that your task was saved. Your text is kept here. Check your connection and queue before retrying.';
        }
      }finally{saving=false;}
    };
  };
</script>

<form method="POST" action="?/quickAdd" use:enhance={save} class="quick-add command-quick-add" aria-busy={saving}>
  <input type="hidden" name="profileId" value={profileId}>
  <input type="hidden" name="planDate" value={date}>
  <label for="quick-title">Quick add</label>
  <input id="quick-title" name="title" required bind:value={title} readonly={saving} placeholder="Capture a task for today" oninput={(event)=>keepDraft(event.currentTarget.value)} aria-describedby={(feedback??error)?'quick-add-feedback':undefined}>
  <button disabled={!ready||saving}>{saving?'Adding…':'Add task'}</button>
  <noscript><button>Add task</button></noscript>
</form>
{#if feedback??error}<p id="quick-add-feedback" class="notice error" role="alert">{feedback??error}</p>{/if}
