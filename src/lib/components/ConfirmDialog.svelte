<script lang="ts">
  import { page } from '$app/state';
  import { tick } from 'svelte';
  import TrashIcon from './TrashIcon.svelte';
  let {action,id,label,description,baseName,stateVersion,dialogKey=String(id),triggerText=''}:{action:string;id:number;baseName?:string;stateVersion?:number;label:string;description:string;dialogKey?:string;triggerText?:string}=$props();
  let observed=$state<{name?:string;version?:number}>();
  let dialog:HTMLDialogElement;
  let trigger:HTMLButtonElement;
  let cancel:HTMLButtonElement;
  let titleId=$derived(`confirm-title-${dialogKey}`);
  let descriptionId=$derived(`confirm-description-${dialogKey}`);
  async function openDialog(){observed={name:baseName,version:stateVersion};dialog.showModal();await tick();cancel?.focus();}
  function closeDialog(){dialog.close();}
  function restoreFocus(){
    // A confirmed deletion can unmount the trigger before the close event.
    if(trigger?.isConnected)trigger.focus({preventScroll:true});
  }
</script>

<button bind:this={trigger} type="button" class={`delete-trigger ${triggerText?'confirm-danger':'secondary icon-button'}`} aria-label={label} title={label} aria-haspopup="dialog" onclick={openDialog}><TrashIcon />{#if triggerText}<span>{triggerText}</span>{/if}</button>
<dialog bind:this={dialog} class="confirm-dialog" aria-labelledby={titleId} aria-describedby={descriptionId} onclose={restoreFocus}>
  <div class="confirm-dialog-body"><p class="eyebrow">Confirm deletion</p><h2 id={titleId}>{label}?</h2><p id={descriptionId}>{description}</p></div>
  <div class="confirm-dialog-actions"><form method="dialog"><button bind:this={cancel} class="secondary">Cancel</button></form><form method="POST" {action}><input type="hidden" name="planId" value={page.data.planId}><input type="hidden" name="id" value={id}>{#if observed?.version!==undefined}<input type="hidden" name="stateVersion" value={observed.version}>{/if}{#if observed?.name!==undefined}<input type="hidden" name="baseName" value={observed.name}>{/if}<button class="confirm-danger">Delete</button></form></div>
  <button type="button" class="icon confirm-close" aria-label="Cancel deletion" onclick={closeDialog}>×</button>
</dialog>
<noscript><details class="project-delete-fallback"><summary>{label}</summary><p>{description}</p><form method="POST" {action}><input type="hidden" name="planId" value={page.data.planId}><input type="hidden" name="id" value={id}>{#if baseName!==undefined}<input type="hidden" name="baseName" value={baseName}>{/if}{#if stateVersion!==undefined}<input type="hidden" name="stateVersion" value={stateVersion}>{/if}<button class="confirm-danger">Confirm delete</button></form></details></noscript>
