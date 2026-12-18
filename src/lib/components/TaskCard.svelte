<script lang="ts">
  import { composingText } from '$lib/keyboard';
  import { projectMembershipBlock } from '$lib/domain/rules';
  import { ScheduleEditor } from '$lib/schedule-editor.svelte';
  import { planForms } from '$lib/plan-form';
  import { page } from '$app/state';
  import { submitChange } from '$lib/save-receipt';
  import { deserialize } from '$app/forms';
  import { captureTaskPosition, refreshTask } from '$lib/task-scroll';
  import QueueOwner from './QueueOwner.svelte';
  import { tick, onMount, onDestroy } from 'svelte';
  import { maxHours, maxLeadDays } from '$lib/domain/task-edit';
  import { TaskSaveGroup, TaskAutosave, TaskSaveRejected, taskDraft, taskDraftKey, draftKeys, draftFields, type SaveState, type TaskDraft, type TaskAutosaveOptions } from '$lib/task-autosave';
  import { getTaskSaves } from '$lib/task-save-context';
  import { projectTone, taskStatus } from '$lib/presentation/task';
  import ConfirmDialog from './ConfirmDialog.svelte';
  import DependencyEditor from './DependencyEditor.svelte';
  const planForm = planForms();

  type Mode='focus'|'queue'|'list';
  import type { DragControls } from '$lib/task-drag.svelte';
  let {task,profileId,allTasks=[],projects=[],profiles=[],meta={prerequisites:[],dependents:[],history:[]},planningControls=true,nowAction,inNow=false,stateAction='?/state',drag,mode='list',focusRole,onWorkNow,workBusy=false,date,planDate,actionQuery=''}:{task:any;profileId?:number;allTasks?:any[];projects?:any[];profiles?:{id:number;name:string}[];meta?:any;planningControls?:boolean;nowAction?:string;inNow?:boolean;stateAction?:string;drag?:DragControls;mode?:Mode;focusRole?:'now'|'deck';onWorkNow?:()=>void;workBusy?:boolean;date?:string;planDate?:string;actionQuery?:string}=$props();
  function taskAction(name:string){return `?/${name}${actionQuery?`&${actionQuery}`:''}`;}
  let actionBusy=$state(false);
  let actionError=$state('');
  // Forms with their own handlers preventDefault; the remaining task actions share this path.
  async function submitTaskAction(event:SubmitEvent){
    const form=event.target;
    if(event.defaultPrevented||!(form instanceof HTMLFormElement)||form.method.toLowerCase()!=='post')return;
    event.preventDefault();if(actionBusy)return;
    actionBusy=true;actionError='';
    try{
      // A flush can refresh the Task, including the checkbox's next action.
      const body=planForm(task.key,form);
      const dialog=form.closest('dialog');
      if(!await taskSaves.flush()){dialog?.close();return;}
      if(!form.isConnected)return;
      const result=await submitChange(form.action,body,()=>{
        dialog?.close();
        return refreshTask(task.id);
      });
      if(!result.saved)dialog?.close();
      actionError=result.error;
    }catch{actionError='Could not confirm this change. Check your connection and try again.';}
    finally{actionBusy=false;}
  }
  let planBusy=$state(false);
  let planError=$state('');
  let planFeedback=$state('');
  async function toggleNow(event:SubmitEvent){
    event.preventDefault();if(planBusy)return;
    const form=event.currentTarget as HTMLFormElement;const removing=inNow;planBusy=true;planError='';planFeedback=removing?'Unqueuing…':'Queuing up…';
    try{
      const body=planForm(task.key,form);
      if(!await taskSaves.flush()){planError='Save your task edits before changing the queue.';planFeedback='';return;}
      if(!form.isConnected)return;
      const result=await submitChange(form.action,body,()=>refreshTask(task.id));
      planError=result.error;
      planFeedback=result.saved?`${task.title} ${removing?'unqueued':'queued up'}.`:'';
    }catch{planError='Could not confirm this queue change. Refresh and try again.';planFeedback='';}
    finally{planBusy=false;}
  }
  const schedulePlan=$derived(page.data.planId);
  const scheduleTask=$derived(task.key);
  const scheduling=$derived(new ScheduleEditor(schedulePlan,scheduleTask,()=>task,()=>page.data.activeProfile));
  const schedule=$derived(scheduling.draft);
  // Only the Schedule's own save may bypass its navigation guard. Other
  // actions must still protect an in-flight draft if storage failed.
  const scheduleGuard={
    get pending(){return scheduling.blocksNavigation;},
    flush:async()=>scheduling.canLeave(),
  };
  function saveSchedule(event:Event){
    event.preventDefault();
    const form=event.currentTarget instanceof HTMLFormElement?event.currentTarget:(event.currentTarget as HTMLSelectElement).form!;
    const remove=event instanceof SubmitEvent ? event.submitter?.getAttribute('name')==='remove'
      : schedule?.assignee==='none' && !!task.start_date;
    return scheduling.save(form.action,remove,()=>taskSaves.flush(scheduleGuard),()=>refreshTask(task.id));
  }
  let open=$state(false);
  let card:HTMLElement;
  let closing=false;
  let editFormId=$derived(`task-edit-${mode}-${task.id}`);
  const taskSaves=getTaskSaves();
  let saveState=$state.raw<SaveState|null>(null);
  const draft=$derived(saveState?.draft);
  let editForm=$state<HTMLFormElement>();
  let editor:TaskAutosave|undefined;
  let edits:TaskSaveGroup;
  const trackRelationship=(receipt:Promise<boolean>)=>edits.track(receipt);
  let unregister:(()=>void)|undefined;
  let composing=$state(false);
  function draftStorage(){try{return window.localStorage;}catch{return undefined;}}
  const contentKey=$derived(taskDraftKey(page.data.planId,task.key,page.data.activeProfile.key));
  const contentLocked=$derived(saveState?.key!==contentKey);
  let writerName=$state('');
  function contentOptions():TaskAutosaveOptions{
    const {key:actor,id:actorId,name}=page.data.activeProfile;
    const origin=page.data.planId;
    const taskKey=task.key;
    const action=new URL(taskAction('edit'),window.location.href).href;
    return {initial:taskDraft(task),key:contentKey,storage:draftStorage(),
      changed:(state)=>{writerName=name;saveState=state;},
      save:async(snapshot,original)=>{
        if(page.data.planId!==origin || task.key!==taskKey || page.data.activeProfile.key!==actor)
          throw new TaskSaveRejected(`Profile or task changed. Return to ${name} to save this draft.`);
        const body=planForm(taskKey);body.set('id',String(task.id));
        body.set('profileId',String(actorId));body.set('actorKey',actor);
        body.set('editBase',JSON.stringify(original));
        for(const field of draftFields)body.set(field,snapshot[field]);
        let result;
        try{
          const response=await fetch(action,{method:'POST',body,headers:{'x-sveltekit-action':'true'}});
          result=deserialize(await response.text());
        }catch{throw new Error('Could not save. Your edits are kept; retry.');}
        if(result.type==='failure')throw new TaskSaveRejected(String(result.data?.error??'Could not save. Retry.'));
        if(result.type!=='success')throw new Error('Could not save. Your edits are kept; retry.');
        // The draft is independent of refreshed server props, including edits typed in flight.
        await refreshTask(task.id).catch(()=>{});
      }};
  }
  // Hand off the writer before the first keystroke. The Schedule has its own owner.
  $effect.pre(()=>{
    if(open && contentLocked && !saveState?.pending && !composing && editor)
      editor=editor.handoff(contentOptions());
  });
  function startEditor(){
    editor=new TaskAutosave(contentOptions());
    const stopWatching=scheduling.watchReceipts();
    edits=new TaskSaveGroup();
    edits.register({
      get pending(){return !!editor?.pending;},
      flush:flushTask,
    });
    const stopSaving=taskSaves.register(scheduleGuard,edits);
    unregister=()=>{stopWatching();stopSaving();};
    scheduling.open();
    open=true;
  }
  onMount(()=>{
    // Reopen recovered work so an interrupted save is visible, never silently overwritten.
    if(task.state==='open' && scheduling.needsRecovery){startEditor();return;}
    try{const storage=draftStorage();if(storage&&draftKeys(storage,contentKey,taskDraft(task)).length)startEditor();}catch{/* Storage may be disabled. */}
  });
  onDestroy(()=>{unregister?.();editor?.dispose();});
  function captureDraft(event:Event){
    if(contentLocked)return;
    const current=event.currentTarget;
    const form=current instanceof HTMLFormElement?current:(current as HTMLInputElement|HTMLTextAreaElement).form;
    if(!form)return;
    const data=new FormData(form);
    const next=Object.fromEntries(draftFields.map(field=>[field,String(data.get(field)??'')])) as TaskDraft;
    const target=event.target;
    const immediate=target instanceof HTMLSelectElement||(target instanceof HTMLInputElement&&target.type==='date');
    const invalid=Array.from(form.elements).find((field):field is HTMLInputElement|HTMLTextAreaElement=>(field instanceof HTMLInputElement||field instanceof HTMLTextAreaElement)&&!field.validity.valid);
    editor?.update(next,immediate&&!composing,invalid?.validationMessage??'');
    if(composing)editor?.pause();
  }
  let discarding=$state(false);
  async function discardTaskEdits(){
    if(!editor || discarding || composing || contentLocked || saveState?.saving)return;
    const previous=saveState;
    discarding=true;
    actionError='';
    try{
      await refreshTask(task.id);
      // More typing during the refresh must win over an older discard.
      if(previous===saveState && !contentLocked)editor?.discard(taskDraft(task));
    }catch{
      actionError='Could not refresh this task. Your edits are still here.';
    }finally{discarding=false;}
  }
  function leaveTaskField(event:FocusEvent){
    if(!composing && !(event.relatedTarget instanceof HTMLElement && event.relatedTarget.hasAttribute('data-discard-task')))void flushTask();
  }
  async function flushTask(){
    if(composing||contentLocked)return false;
    const saved=await editor?.flush()??true;
    if(!saved){await tick();editForm?.reportValidity();Array.from(editForm?.elements??[]).find((field):field is HTMLInputElement|HTMLTextAreaElement=>(field instanceof HTMLInputElement||field instanceof HTMLTextAreaElement)&&!field.validity.valid)?.focus();}
    return saved;
  }
  function saveTask(event:SubmitEvent){event.preventDefault();void flushTask();}
  function editKeydown(event:KeyboardEvent){
    if(event.key!=='Enter'||composingText(event)||composing)return;
    const field=event.target;
    if(!(field instanceof HTMLInputElement||field instanceof HTMLTextAreaElement||field instanceof HTMLSelectElement))return;
    event.preventDefault();
    if(['title','duration','remainingHours','leadTimeDays'].includes(field.name))void toggleOpen();
    else void flushTask();
  }
  let projectQuery=$state('');
  let projectMenuOpen=$state(false);
  let projectBusy=$state(false);
  let projectError=$state('');
  let projectActiveIndex=$state(0);
  let tagsDirty=$state(false);
  let selectedProjectIds=$derived<number[]>(task.project_ids??[]);
  let projectOptions=$derived<any[]>(projects);
  let assignedProjects=$derived(projectOptions.filter((project:any)=>selectedProjectIds.includes(project.id)));
  let visibleProjects=$derived(open?assignedProjects:assignedProjects.slice(0,2));
  let hiddenProjects=$derived(assignedProjects.slice(2));
  let availableProjects=$derived(projectOptions.filter((project:any)=>!projectMembershipBlock(project.state)&&!selectedProjectIds.includes(project.id)));
  let matchingProjects=$derived.by(()=>{const query=projectQuery.trim().toLocaleLowerCase();return query?availableProjects.filter((project:any)=>project.name.toLocaleLowerCase().includes(query)):availableProjects;});
  let status=$derived(taskStatus(task,date));
  let activeOptionId=$derived(projectMenuOpen?`project-option-${task.id}-${projectActiveIndex}`:undefined);
  function complete(event:Event){const input=event.currentTarget as HTMLInputElement;input.checked=task.state==='completed';input.form?.requestSubmit();}
  function focusProjectInput(){document.getElementById(`project-picker-${task.id}`)?.focus();}
  async function closeEditor(){
    if(!open||closing||!scheduling.canLeave(true))return;
    closing=true;
    try{
      if(!await edits.flush()||!scheduling.canLeave(true))return;
      const restore=captureTaskPosition(task.id);
      open=false;unregister?.();unregister=undefined;editor?.dispose();editor=undefined;
      projectMenuOpen=false;
      if(tagsDirty){tagsDirty=false;await refreshTask(task.id);}
      await restore();
    }finally{closing=false;}
  }
  async function toggleOpen(){
    if(!open){startEditor();await tick();document.getElementById(`${editFormId}-title`)?.focus();return;}
    await closeEditor();
    // Unlinking from the current Project can remove this card on refresh.
    if(!open){await tick();card?.querySelector<HTMLButtonElement>('button.task-title')?.focus({preventScroll:true});}
  }
  function outsideClick(event:MouseEvent){
    if(open&&!event.composedPath().includes(card))void closeEditor();
  }
  function postProject(action:string,data:FormData,apply:(receipt?:Record<string,unknown>)=>void){
    if(projectBusy)return;
    projectBusy=true;
    projectError='';
    void trackRelationship(submitChange(taskAction(action),data,receipt=>{
      tagsDirty=true;
      apply(receipt);
    }).then(result=>{
      projectError=result.error;
      return result.saved&&!result.error;
    }).finally(()=>{
      projectBusy=false;
      if(action!=='removeProject'&&!projectError&&!closing)void tick().then(focusProjectInput);
    }));
  }
  function linkProject(project:{id:number}){
    // Content autosave may have refreshed both lists before this receipt.
    if(!selectedProjectIds.includes(project.id))selectedProjectIds=[...selectedProjectIds,project.id];
    projectQuery='';projectActiveIndex=0;projectMenuOpen=!closing;
  }
  function addProject(project:any){
    const data=planForm(task.key);data.set('taskId',String(task.id));data.set('projectId',String(project.id));
    postProject('addProject',data,()=>linkProject(project));
  }
  function removeProject(project:any){
    const data=planForm(task.key);data.set('taskId',String(task.id));data.set('projectId',String(project.id));
    postProject('removeProject',data,()=>{selectedProjectIds=selectedProjectIds.filter((id)=>id!==project.id);});
  }
  async function createProject(){
    const name=projectQuery.trim();
    if(!name){projectError='Type a project name first.';projectMenuOpen=true;await tick();focusProjectInput();return;}
    const data=planForm(task.key);data.set('taskId',String(task.id));data.set('projectName',name);
    postProject('createProjectTag',data,result=>{
      const project=result?.project as {id:number;name:string}|undefined;
      if(!project||!Number.isSafeInteger(project.id)||typeof project.name!=='string')throw Error('Missing Project');
      if(!projectOptions.some(item=>item.id===project.id))projectOptions=[...projectOptions,project];
      linkProject(project);
    });
  }
  function projectKeydown(event:KeyboardEvent){
    if(composingText(event))return;
    const optionCount=matchingProjects.length+1;
    if(event.key==='Escape'){event.preventDefault();projectMenuOpen=false;return;}
    if(event.key==='ArrowDown'||event.key==='ArrowUp'){event.preventDefault();projectMenuOpen=true;projectActiveIndex=(projectActiveIndex+(event.key==='ArrowDown'?1:-1)+optionCount)%optionCount;return;}
    if(event.key!=='Enter'||!projectMenuOpen)return;
    event.preventDefault();
    if(projectActiveIndex<matchingProjects.length)void addProject(matchingProjects[projectActiveIndex]);else void createProject();
  }
  function leaveProjectPicker(event:FocusEvent){if(!(event.currentTarget as HTMLElement).contains(event.relatedTarget as Node|null))projectMenuOpen=false;}
</script>

<svelte:window onclickcapture={outsideClick} />

<article bind:this={card} data-task-id={task.id} data-flush-task-saves onsubmit={submitTaskAction} aria-busy={actionBusy} class:task-card-expanded={open} class:task-card-now={focusRole==='now'} class={`task-card task-card-${mode}`}>
  {#if focusRole==='now'}<div class="focus-role">Now</div>{/if}
  <div class="task-row" class:task-row-has-now={Boolean(nowAction)} class:task-row-has-drag={Boolean(drag)}>
    {#if drag||mode==='queue'}<div class="task-leading">
    {#if drag}<button type="button" class="drag-handle" class:active={drag.active} disabled={drag.disabled} data-drag-handle={task.id} aria-label={`Drag ${task.title}`} aria-pressed={drag.active} aria-describedby={drag.instructionsId} onpointerdown={drag.onpointerdown} onpointermove={drag.onpointermove} onpointerup={drag.onpointerup} onpointercancel={drag.onpointercancel} onblur={drag.onblur} onkeydown={drag.onkeydown}><span aria-hidden="true">⠿</span></button>{/if}
      {#if mode==='queue'&&planningControls}<form method="POST" action="?/section"><input type="hidden" name="profileId" value={profileId}>{#if planDate}<input type="hidden" name="planDate" value={planDate}>{/if}<input type="hidden" name="id" value={task.id}><input type="hidden" name="section" value="focus"><input type="hidden" name="moveVersion" value={task.moveVersion??0}><button class="secondary compact-action" disabled={actionBusy||task.section==='focus'}>Focus</button></form>{/if}
    </div>{/if}
    {#if nowAction}<div class="now-add-control">
      {#if task.otherQueueOwner}<QueueOwner name={task.otherQueueOwner} />
      {:else}<form method="POST" action={nowAction} onsubmit={toggleNow}><input type="hidden" name="profileId" value={profileId}>{#if planDate}<input type="hidden" name="planDate" value={planDate}>{/if}<input type="hidden" name="taskId" value={task.id}><input type="hidden" name="planned" value={inNow?'false':'true'}><button class="secondary compact-action now-toggle" disabled={planBusy||drag?.disabled} aria-label={inNow?`Unqueue ${task.title}`:`Queue up ${task.title}`} aria-pressed={inNow} aria-busy={planBusy} title={inNow?'Unqueue':'Queue up'}>{planBusy?(inNow?'Unqueuing…':'Queuing…'):inNow?'Queued up':'Queue up'}</button></form><span class="sr-only" role="status">{planFeedback}</span>{/if}
    </div>{/if}
    <form method="POST" action={stateAction} class="completion-form">{#if profileId}<input type="hidden" name="profileId" value={profileId}>{/if}{#if planDate}<input type="hidden" name="planDate" value={planDate}>{/if}<input type="hidden" name="id" value={task.id}><input type="hidden" name="stateVersion" value={task.stateVersion??0}><input type="hidden" name="state" value={task.state==='completed'?'open':'completed'}><label class="completion-hitbox" title={task.state==='completed'?`Mark ${task.title} incomplete`:`Complete ${task.title}`}><input class="completion-checkbox" type="checkbox" disabled={actionBusy} checked={task.state==='completed'} aria-label={task.state==='completed'?`Mark ${task.title} incomplete`:`Complete ${task.title}`} onchange={complete}></label></form>
    {#if open&&draft}
      <div class="task-title title-editor">
        <textarea rows="1" id={`${editFormId}-title`} form={editFormId} name="title" disabled={contentLocked} aria-label="Title" value={draft.title} required oninput={captureDraft} onkeydown={editKeydown} onblur={leaveTaskField} oncompositionstart={()=>{composing=true;editor?.pause();}} oncompositionend={(event)=>{composing=false;captureDraft(event);}}></textarea>
        <button type="button" class="icon title-collapse" aria-label={`Close ${task.title}`} aria-expanded="true" onclick={toggleOpen} title="Close details">⌃</button>
      </div>
    {:else}<button class="task-title" aria-label={`Edit ${task.title}`} aria-expanded={open} onclick={toggleOpen}>{task.title}</button>{/if}
    {#if focusRole==='now'&&!open&&task.details}<p class="focus-notes">{task.details}</p>{/if}
    <div class="indicators">
      {#if task.pending}<span class="pill">Pending</span>{/if}
      {#each visibleProjects as project (project.id)}<span class={`pill project-pill tone-${projectTone(project.id)}`}>{project.name}</span>{/each}
      {#if !open&&hiddenProjects.length}<span class="pill project-overflow" aria-label={`${hiddenProjects.length} more projects: ${hiddenProjects.map((project:any)=>project.name).join(', ')}`} title={hiddenProjects.map((project:any)=>project.name).join(', ')}>+{hiddenProjects.length}</span>{/if}
      <span class={`status-chip status-${status.key}`}>{status.label}</span>
      {#if task.duration_bucket}<span class="duration-chip">{task.duration_bucket}</span>{/if}
    </div>
    <div class="task-row-actions">
      {#if mode==='queue'&&planningControls}<form method="POST" action="?/remove"><input type="hidden" name="profileId" value={profileId}>{#if planDate}<input type="hidden" name="planDate" value={planDate}>{/if}<input type="hidden" name="id" value={task.id}><button class="icon queue-remove" disabled={actionBusy} aria-label={`Remove ${task.title} from queue`} title="Remove from queue"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg></button></form>{/if}
    </div>
  </div>
  {#if focusRole==='deck'&&onWorkNow}<button type="button" class="focus-work-now" disabled={workBusy} onclick={onWorkNow}>Work on this</button>{/if}
  {#if actionError}<p class="plan-error danger" role="alert">{actionError}</p>{/if}
  {#if planError}<p class="plan-error danger" role="alert">{planError}</p>{/if}
  {#if open&&draft}<div class="task-details">
    <form bind:this={editForm} id={editFormId} data-task-autosave method="POST" action={taskAction('edit')} class="stack" onsubmit={saveTask} oninput={captureDraft} onchange={(event)=>{if(event.target instanceof HTMLSelectElement||(event.target instanceof HTMLInputElement&&event.target.type==='date'))captureDraft(event);}} onfocusout={leaveTaskField} oncompositionstart={()=>{composing=true;editor?.pause();}} oncompositionend={(event)=>{composing=false;captureDraft(event);}}><input type="hidden" name="id" value={task.id}><div class="task-save"><span class={saveState?.error?'danger':'muted'} role="status">{saveState?.saving?'Saving…':saveState?.error?'Not saved':saveState?.recovered?'Recovered unsaved edits':saveState?.dirty||scheduling.dirty?'Unsaved changes':'Saved'}</span>{#if saveState?.error}<p class="danger" role="alert">{saveState.error}</p>{/if}{#if saveState?.error||saveState?.recovered}<button type="submit" form={editFormId} class="secondary" disabled={contentLocked||saveState?.saving}>{saveState?.recovered?'Save recovered edits':'Retry'}</button>
      <button type="button" class="secondary" data-discard-task disabled={contentLocked||discarding||saveState?.saving} onmousedown={event=>event.preventDefault()} onclick={discardTaskEdits}>Discard task edits</button>{/if}{#if saveState?.storageError&&saveState.dirty}<p class="danger" role="alert">Draft recovery is unavailable in this browser. Keep this page open until saved.</p>{/if}</div><label>Notes<textarea name="details" disabled={contentLocked} rows="3" value={draft.details}></textarea></label><div class="form-grid"><label>Duration<select name="duration" disabled={contentLocked} value={draft.duration} onkeydown={editKeydown}><option value="">None</option>{#each ['15m','30m','1h','2h+'] as duration (duration)}<option value={duration}>{duration}</option>{/each}</select></label><label>Due date<input type="date" name="dueAt" disabled={contentLocked} onkeydown={editKeydown} value={draft.dueAt}></label></div><div class="form-grid"><label>Remaining effort (hours)<input name="remainingHours" disabled={contentLocked} onkeydown={editKeydown} type="number" min="0" max={maxHours} step="any" value={draft.remainingHours} placeholder="Unknown"></label><label>Remaining lead time (days)<input name="leadTimeDays" disabled={contentLocked} onkeydown={editKeydown} type="number" min="0" max={maxLeadDays} step="1" value={draft.leadTimeDays}></label></div><p class="muted">Effort is hands-on work left. Lead time is additional calendar time for waiting or delivery. Update both as work progresses; blank effort uses Duration as an estimate.</p></form>
    {#if contentLocked}
      <p class="danger" role="alert">Switch back to {writerName} to continue editing this draft.</p>
    {/if}
    {#if contentLocked && saveState?.dirty && !saveState.saving && !saveState.storageError && !scheduling.unsafe}
      <button type="button" class="secondary" onclick={()=>{unregister?.();editor?.dispose();editor=undefined;open=false;}}>Keep draft for original profile and close</button>
    {/if}
    <section class="task-projects"><h3>Projects</h3><div class="project-multiselect" onfocusout={leaveProjectPicker}>{#if assignedProjects.length}<div class="tag-list">{#each assignedProjects as project (project.id)}<button type="button" class={`tag tone-${projectTone(project.id)}`} disabled={projectBusy} aria-label={`Remove ${project.name} from ${task.title}`} onclick={()=>removeProject(project)}><span class="tag-label">{project.name}</span><span aria-hidden="true">×</span></button>{/each}</div>{/if}<label class="sr-only" for={`project-picker-${task.id}`}>Add project</label><input bind:value={projectQuery} id={`project-picker-${task.id}`} role="combobox" aria-expanded={projectMenuOpen} aria-controls={`project-options-${task.id}`} aria-activedescendant={activeOptionId} aria-autocomplete="list" autocomplete="off" placeholder={assignedProjects.length?'Add another project…':'Add a project…'} disabled={projectBusy} onfocus={()=>projectMenuOpen=true} onclick={()=>projectMenuOpen=true} oninput={()=>{projectMenuOpen=true;projectActiveIndex=0;}} onkeydown={projectKeydown}>{#if projectMenuOpen}<div class="project-options" id={`project-options-${task.id}`} role="listbox" aria-label="Project options">{#each matchingProjects as project,index (project.id)}<button id={`project-option-${task.id}-${index}`} type="button" role="option" aria-selected={projectActiveIndex===index} class:active={projectActiveIndex===index} disabled={projectBusy} onpointerenter={()=>projectActiveIndex=index} onmousedown={(event)=>event.preventDefault()} onclick={()=>addProject(project)}>{project.name}</button>{/each}<button id={`project-option-${task.id}-${matchingProjects.length}`} type="button" class="new-project-option" class:active={projectActiveIndex===matchingProjects.length} role="option" aria-selected={projectActiveIndex===matchingProjects.length} disabled={projectBusy} onpointerenter={()=>projectActiveIndex=matchingProjects.length} onmousedown={(event)=>event.preventDefault()} onclick={createProject}>+ New project{projectQuery.trim()?` “${projectQuery.trim()}”`:''}</button></div>{/if}</div>{#if projectBusy}<p class="project-busy" role="status"><span class="spinner" aria-hidden="true"></span>Updating projects…</p>{/if}{#if projectError}<p class="danger project-error" role="alert">{projectError}</p>{/if}</section>
    {#if schedule && task.state==='open'&&profiles.length}<form class="stack" data-task-autosave method="POST" action={taskAction('schedule')} onsubmit={saveSchedule}>
      <input type="hidden" name="profileId" value={profileId}><input type="hidden" name="taskId" value={task.id}>
      <div class="form-grid">
        <label>Start date<input type="date" name="startDate" oninput={event=>scheduling.edit({date:event.currentTarget.value})} value={schedule.date} disabled={scheduling.locked}></label>
        <label>Assigned to<select name="assigneeId" value={schedule.assignee} disabled={scheduling.locked}
          onchange={event=>{scheduling.edit({assignee:event.currentTarget.value});void saveSchedule(event);}}>
          {#if task.start_date}<option value="none">No one (remove schedule)</option>
          {:else}<option value="" disabled>No one (unscheduled)</option>{/if}
          {#each profiles as profile (profile.id)}<option value={String(profile.id)}>{profile.name}</option>{/each}
          <option value="everyone">Everyone</option>
        </select></label>
      </div>
      <p class="muted">{task.start_date?'':'Unscheduled. '}Choosing a recipient saves immediately. A blank date starts today.</p>
      {#if scheduling.otherAuthor}<p class="danger" role="alert">Switch back to {schedule.actor.name} to save this schedule, or discard the changes.</p>{/if}
      {#if scheduling.error}<p class="danger" role="alert">{scheduling.error}</p>{/if}
      {#if scheduling.cleanup}
        <p class="danger" role="alert">Schedule saved. The old draft could return on reload. Retry draft cleanup before reloading.</p>
        <button type="button" class="secondary" disabled={scheduling.busy} onclick={()=>scheduling.retryCleanup()}>Retry draft cleanup</button>
      {/if}
      {#if scheduling.unsafe}<p class="danger" role="alert">Schedule recovery is unavailable. Keep this tab open until saved.</p>{/if}
      <div class="actions">
        <button class="secondary" disabled={scheduling.locked||(scheduling.cleanup&&!scheduling.dirty)}>{scheduling.busy?'Saving…':'Save schedule'}</button>
        {#if scheduling.dirty}<button type="button" class="secondary" disabled={scheduling.busy} onclick={()=>scheduling.discard()}>Discard schedule changes</button>{/if}
        {#if task.start_date}<button name="remove" class="secondary" disabled={scheduling.locked}>Remove schedule</button>{/if}
      </div>
    </form>{/if}
    <DependencyEditor {trackRelationship} taskId={task.id} taskKey={task.key} {allTasks} {actionQuery} prerequisites={meta.prerequisites} dependents={meta.dependents} />
    <div class="task-footer">
      <details><summary>History</summary>{#if meta.history.length}<ol class="history-list">{#each meta.history as event (event.id)}<li><strong>{String(event.event_type).replaceAll('_',' ')}</strong> <small>{event.created_at}</small></li>{/each}</ol>{:else}<p class="muted">No history.</p>{/if}</details>
      <div class="task-delete"><ConfirmDialog stateVersion={task.stateVersion??0} action={taskAction('deleteTask')} id={task.id} dialogKey={`task-editor-${mode}-${task.id}`} label={`Delete ${task.title}`} triggerText="Delete" description="This permanently deletes the task from every profile, plan, and project." /></div>
    </div>
  </div>{/if}
</article>

<style>
  .task-footer { display: flex; align-items: flex-start; gap: 1rem; }
  .task-footer > details { flex: 1; min-width: 0; }
  .task-delete { flex: none; }
  .title-editor { display: flex; align-items: center; gap: .25rem; }
  .title-editor textarea { flex: 1; min-width: 0; width: 100%; field-sizing: content; resize: none; overflow: hidden; padding: .35rem 0; color: inherit; font: inherit; background: transparent; border: 1px solid transparent; border-radius: 2px; }
  .title-editor textarea:hover { border-bottom-color: var(--border); }
  .title-editor textarea:focus { outline: none; border-bottom-color: var(--accent); box-shadow: 0 1px 0 var(--accent); }
  .title-collapse { flex: none; color: var(--muted); }
  .title-editor:hover { color: var(--text); }
  .task-save { flex: 1; min-width: 0; display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: .5rem .75rem; text-align: right; font-size: .8rem; }
  .task-save p { flex-basis: 100%; margin: 0; overflow-wrap: anywhere; }
  .task-card:not(.task-card-focus) .task-row.task-row-has-now { grid-template-columns: auto auto minmax(0,1fr) minmax(0,auto) auto; }
  .task-card:not(.task-card-focus) .task-row.task-row-has-now.task-row-has-drag { grid-template-columns: auto auto auto minmax(0,1fr) minmax(0,auto) auto; }
  .now-add-control { min-width: 6.75rem; padding-left: .5rem; }
  .now-toggle { width: 100%; }
  .now-toggle[aria-pressed="true"] { color: var(--accent); border-color: var(--accent); background: var(--accent-fill); }
  .task-leading { display: flex; align-items: center; }
  .task-card.task-card-queue .task-row { grid-template-columns: auto auto minmax(0,1fr) minmax(0,auto) auto; }
  .queue-remove { color: var(--muted); }
  .queue-remove:hover { color: var(--text); }
  .plan-error { margin: 0; padding: .25rem .75rem .75rem; font-size: .85rem; }
  @media (max-width: 48rem) {
    .task-card.task-card-queue .task-row { grid-template-columns: auto auto minmax(0,1fr) auto; }
    .task-card.task-card-queue .indicators { grid-column: 3; grid-row: 2; }
    .task-card.task-card-queue .task-row-actions { grid-column: 4; grid-row: 1; }
    .task-card:not(.task-card-focus) .task-row.task-row-has-now { grid-template-columns: auto auto minmax(0,1fr); }
    .task-row.task-row-has-now .indicators { grid-column: 3; grid-row: 2; }
    .task-row.task-row-has-now .task-row-actions { display: none; }
    .task-card:not(.task-card-focus) .task-row.task-row-has-now.task-row-has-drag { grid-template-columns: auto auto auto minmax(0,1fr); }
    .task-row.task-row-has-now.task-row-has-drag .indicators { grid-column: 4; }
  }
</style>
