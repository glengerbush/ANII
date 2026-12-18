<script module lang="ts">
  import { SvelteMap } from 'svelte/reactivity';
  export type RenameDraft={original:string;name:string;saving:boolean};
</script>

<script lang="ts">
  import { page } from '$app/state';
  import { onMount } from 'svelte';
  import { enhance } from '$app/forms';
  import { getTaskSaves } from '$lib/task-save-context';
  import ConfirmDialog from './ConfirmDialog.svelte';
  import PencilIcon from './PencilIcon.svelte';
  const taskSaves=getTaskSaves();
  let {project,renameAction='?/rename',deleteAction='?/delete',drafts=new SvelteMap(),onrestore}:{
    project:{id:number;key?:string;name:string;stateVersion?:number};renameAction?:string;deleteAction?:string;
    drafts?:SvelteMap<string|number,RenameDraft>;onrestore?:()=>void;
  }=$props();
  // A sync can assign a permanent numeric ID or move a card between lists.
  // A server-rendered card may have opened before its public key arrived.
  const identity=$derived(drafts.has(project.id)?project.id:project.key??project.id);
  const draft=$derived(drafts.get(identity));
  const saving=$derived(draft?.saving??false);
  const baseName=$derived(draft?.original??project.name);
  onMount(()=>{if(draft)onrestore?.();});
  function toggle(event:Event & {currentTarget:HTMLDetailsElement}){
    if(!event.currentTarget.isConnected)return;
    if(event.currentTarget.open){
      if(!draft)drafts.set(identity,{original:project.name,name:project.name,saving:false});
    }else if(!saving)drafts.delete(identity);
  }
</script>

<details class="project-name-editor" open={!!draft} ontoggle={toggle}>
  <summary aria-label={`Rename ${project.name}`} title={`Rename ${project.name}`} onclick={(event)=>{if(saving)event.preventDefault();}}><PencilIcon /></summary>
  <div class="project-name-panel">
    <form method="POST" aria-busy={saving} data-flush-task-saves use:enhance={async({cancel,formElement})=>{
      if(saving||!draft){cancel();return;}
      const key=identity, submitted=draft;
      drafts.set(key,{...submitted,saving:true});
      if(taskSaves.pending && (!await taskSaves.flush() || !formElement.isConnected)){
        cancel();drafts.set(key,submitted);return;
      }
      return async({result,update})=>{
        try{await update({reset:false});}
        finally{
          if(result.type==='success')drafts.delete(key);
          else drafts.set(key,submitted);
        }
      };
    }} action={renameAction} class="project-rename-form">
      <input type="hidden" name="planId" value={page.data.planId}>
      <input type="hidden" name="id" value={project.id}>
      <input type="hidden" name="baseName" value={baseName}>
      {#key !!draft}
      <label for={`project-name-${project.id}`}>Project name<input id={`project-name-${project.id}`} name="name" readonly={saving} value={draft?.name??baseName} oninput={event=>{if(draft)drafts.set(identity,{...draft,name:event.currentTarget.value});}} required maxlength="120"></label>
      {/key}
      <div class="actions"><button type="button" class="secondary" disabled={saving} onclick={()=>drafts.delete(identity)}>Cancel</button><button disabled={saving}>Save name</button></div>
    </form>
    <ConfirmDialog baseName={project.name} stateVersion={project.stateVersion??0} action={deleteAction} id={project.id} dialogKey={`project-${project.id}`} label={`Delete ${project.name}`} description="Tasks remain in the backlog. This removes only the project label." />
  </div>
</details>

<style>
  .project-name-editor { flex: none; }
  summary {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 2rem;
    height: 2rem;
    padding: .5rem;
    border-radius: 6px;
    list-style: none;
    color: var(--muted);
    cursor: pointer;
  }
  summary::-webkit-details-marker { display: none; }
  summary:hover, summary:focus-visible, .project-name-editor[open] > summary {
    color: var(--accent);
    background: var(--accent-fill);
  }
  summary :global(svg) { width: 1rem; height: 1rem; }
  .project-name-panel {
    position: absolute;
    z-index: 5;
    inset-inline-start: 0;
    top: calc(100% + .5rem);
    width: min(28rem, 100%);
    display: grid;
    gap: 1rem;
    padding: 1rem;
    border: 1px solid var(--muted);
    border-radius: 8px;
    background: var(--surface);
  }
  @media (pointer: coarse) {
    summary { width: 2.75rem; height: 2.75rem; }
  }
</style>
