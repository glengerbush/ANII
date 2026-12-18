<script lang="ts">
  import { taskDrag } from '$lib/task-drag.svelte';
  import QueueOwner from '$lib/components/QueueOwner.svelte';
  import QuickAdd from '$lib/components/QuickAdd.svelte';
  import ChoreDueList from '$lib/components/ChoreDueList.svelte';
  import { enhance } from '$app/forms';
  import type { SubmitFunction } from '@sveltejs/kit';
  import AiActivity from '$lib/components/AiActivity.svelte';
  import { consumeAiStream } from '$lib/ai-stream';
  import { resolve } from '$app/paths';
  import { onMount } from 'svelte';
  import TaskCard from '$lib/components/TaskCard.svelte';
  import CompletedTasks from '$lib/components/CompletedTasks.svelte';
  import { plannedWorkLabel } from '$lib/presentation/task';
  let {data,form}=$props();
  let checking=$state(false),checkStarted=$state(0),checkStatus=$state(''),checkThinking=$state('');
  let checkResult=$state<any>(null);
  let dismissedCheck=$state(false);
  let dismissedWarnings=$state<string[]>([]);
  const warningKey=$derived(JSON.stringify([data.planId,data.activeProfile.key,data.warningKey]));
  onMount(()=>{try{const saved=JSON.parse(sessionStorage.getItem('anii:dismissed-now-warnings')??'[]');if(Array.isArray(saved))dismissedWarnings=saved.filter(value=>typeof value==='string');}catch{/* Dismissals still work without storage. */}});
  function dismissWarnings(){dismissedWarnings=[...dismissedWarnings,warningKey].slice(-64);try{sessionStorage.setItem('anii:dismissed-now-warnings',JSON.stringify(dismissedWarnings));}catch{/* Optional persistence. */}}

  let checkOrigin=$state({date:'',profile:0});
  const currentCheck=$derived(checkOrigin.date===data.date&&checkOrigin.profile===data.activeProfile.id);
  const checkView=$derived((currentCheck?checkResult:null)??form);
  let resolvingConcern=$state(false);
  const resolveConcern:SubmitFunction=({formData,cancel})=>{
    if(resolvingConcern||checking){cancel();return;}
    const date=data.date,profile=data.activeProfile.id,snapshot=checkView;
    const taskId=Number(formData.get('taskId')),choice=String(formData.get('choice'));
    resolvingConcern=true;
    return async({result,update})=>{
      try{
        if(date!==data.date||profile!==data.activeProfile.id)return;
        checkOrigin={date,profile};
        if(result.type==='success'||result.type==='failure'){
          checkResult={...snapshot,...result.data,
            concerns:result.type==='success'&&(choice==='Keep'||choice==='Move')
              ?snapshot?.concerns?.filter((concern:any)=>concern.taskId!==taskId):snapshot?.concerns,
            error:result.type==='failure'?result.data?.error:undefined
          };
          if(result.type==='success'&&snapshot?.concerns?.length&&!checkResult.concerns?.length)checkStatus='All plan suggestions reviewed.';
          await update({reset:false});
        }else if(result.type==='error'){
          checkResult={...snapshot,error:'Could not save your choice. Try again.'};
        }else await update({reset:false});
      }finally{resolvingConcern=false;}
    };
  };
  async function checkPlan(event:SubmitEvent){
    event.preventDefault();if(checking||resolvingConcern)return;
    const element=event.currentTarget as HTMLFormElement,checkedDate=data.date,profile=data.activeProfile.id;
    dismissedCheck=false;checkOrigin={date:checkedDate,profile};checking=true;checkStarted=Date.now();checkStatus='Starting plan check…';checkThinking='';checkResult=null;
    try{
      const response=await fetch(resolve('/now/check'),{method:'POST',body:new FormData(element)});
      await consumeAiStream(response,event=>{
        if(event.type==='status'||event.type==='tool')checkStatus=event.message;
        if(event.type==='thinking')checkThinking=(checkThinking+event.text).slice(-60_000);
        if(event.type==='error'){checkStatus='Plan check could not finish.';checkResult={error:event.error.message};}
        if(event.type==='done'){
          if(checkedDate!==data.date||profile!==data.activeProfile.id){checkStatus='The day or profile changed. Check this plan again.';return;}
          checkResult=event.result;
          checkStatus=event.result.offline?'Deadline checks finished. AI could not finish.':event.result.concerns.length?'Plan check complete. Review the suggestions below.':'Plan check complete. No additional AI concerns.';
        }
      });
    }catch(error){checkStatus='Plan check could not finish.';checkResult={error:error instanceof Error?error.message:'Check your connection and try again.'};}
    finally{checking=false;}
  }

  const sequentialFocus=$derived(data.settings.focus_layout==='now');
  let focus=$derived(data.tasks.filter((t:any)=>t.section==='focus'));
  let also=$derived(data.tasks.filter((t:any)=>t.section==='also'));
  const drag = taskDrag(() => ({ kind: 'now', date: data.date, focus, also }));
  let plannedLabel=$derived(data.tasks.length?plannedWorkLabel(data.tasks):'Nothing planned yet');
</script>

{#snippet reviewFields(taskId: number)}
  {@const origin=checkView?.origin}
  {@const task=origin?.tasks[taskId]}
  <input type="hidden" name="planId" value={origin?.planId}>
  <input type="hidden" name="profileId" value={origin?.profileId}>
  <input type="hidden" name="actorKey" value={origin?.actorKey}>
  <input type="hidden" name="planDate" value={origin?.planDate}>
  <input type="hidden" name="planRevision" value={origin?.planRevision}>
  <input type="hidden" name="settingsKey" value={origin?.settingsKey}>
  <input type="hidden" name="taskKey" value={task?.taskKey}>
  <input type="hidden" name="taskRevision" value={task?.taskRevision}>
{/snippet}
<svelte:head><title>Now · ANII</title></svelte:head>
<section class="page today-page">
  <div class="command-strip"><div><span class="command-date">{new Date(`${data.date}T12:00`).toLocaleDateString(undefined,{weekday:'long',month:'long',day:'numeric'})}</span><span>{data.activeProfile.name}</span></div><div><span>{data.tasks.length} {data.tasks.length===1?'task':'tasks'}</span><span>{plannedLabel}</span></div></div>
  <header class="page-header today-header"><div><h1>Now</h1></div><div class="actions"><form method="POST" onsubmit={checkPlan} action="?/sanity"><input type="hidden" name="profileId" value={data.activeProfile.id}><input type="hidden" name="planDate" value={data.date}><button disabled={!data.tasks.length||checking||resolvingConcern}>{checking?'Checking…':'Check plan'}</button></form></div></header>
  {#if !data.tasks.length}<section class="today-start" aria-label="Start your day"><h2>{data.completedTasks.length?'All planned tasks are complete':'What would you like to do today?'}</h2><p class="muted">{data.completedTasks.length?'Your completed tasks are below. Add another task whenever you need.':'Add a task, then choose up to three priorities for Focus. Everything else stays in your Queue.'}</p>{#key data.activeProfile.id}<QuickAdd date={data.date} initialTitle={form?.quickAddTitle} error={form?.quickAddTitle!==undefined?form.error:undefined}/>{/key}<a class="button secondary" href={resolve('/backlog')}>Choose from backlog</a></section>{/if}
  {#if form?.error&&form?.quickAddTitle===undefined&&!form?.checked&&!form?.dueTasks&&!(currentCheck&&checkView?.error===form.error)}<p class="notice error" role="alert">{form.error}</p>{/if}
  {#if data.warnings.length&&!dismissedWarnings.includes(warningKey)}<section class="concerns" aria-label="Automatic warnings"><div class="dismiss-heading"><h2>Needs attention</h2><button class="icon" type="button" aria-label="Dismiss needs attention" onclick={dismissWarnings}>×</button></div>{#each data.warnings as warning (`${warning.kind}-${warning.taskId}`)}<p>{warning.message}</p>{/each}</section>{/if}
  {#if !dismissedCheck}
    {#if (currentCheck&&(checkStatus||checkResult))||checkView?.checked||checkView?.dueTasks}<div class="dismiss-check"><button class="secondary" type="button" disabled={checking||resolvingConcern} onclick={()=>dismissedCheck=true}>Dismiss plan check</button></div>{/if}
  {#if currentCheck}<AiActivity busy={checking} startedAt={checkStarted} status={checkStatus} thinking={checkThinking} />{/if}
  {#if checkView?.checked&&!currentCheck}<p class="notice" role="status">Plan check complete.{checkView.concerns?.length?' Review the suggestions below.':' No additional AI concerns.'}</p>{/if}
  {#if checkView?.aiError}<p class="notice error" role="alert">{checkView.aiError}</p>{/if}
  {#if checkView?.error&&(currentCheck||checkView?.checked||checkView?.dueTasks)}<p class="notice error" role="alert">{checkView.error}</p>{/if}
  {#if checkView?.offline}<p class="notice">AI unavailable. Deadline and start-by checks below still ran.</p>{/if}
  {#if form?.concernResult}<p class="notice" role="status">{form.concernResult}</p>{/if}
  {#if checkView?.dueTasks}
    <section class="concerns" aria-label="Due tasks missing from Now">
      <h2>Due, but missing from Now</h2>
      {#if checkView.dueTasks.length}
        <p>{checkView.dueTasks.length} unfinished {checkView.dueTasks.length===1?'task is':'tasks are'} due today or overdue. Add to Queue, then choose Focus yourself.</p>
        {#each checkView.dueTasks as task (task.id)}
          <article>
            <strong>{task.title}</strong>
            <p>{task.due_at!.slice(0,10)<data.calendarDate?'Overdue':'Due today'} · {task.due_at}{task.duration_bucket?` · ${task.duration_bucket}`:''}{task.blocked?' · Blocked by an unfinished prerequisite':''}</p>
            {#if task.otherQueueOwner}<QueueOwner name={task.otherQueueOwner} />{:else}
            <form method="POST" use:enhance={resolveConcern} action="?/concern">
              <input type="hidden" name="taskId" value={task.id}><input type="hidden" name="choice" value="Add">
              {@render reviewFields(task.id)}
              <button class="secondary" disabled={resolvingConcern||checking}>Queue up</button>
            </form>
            {/if}
          </article>
        {/each}
      {:else}<p>No unfinished tasks due today or overdue are missing from this plan.</p>{/if}
    </section>
  {/if}
  {#if checkView?.startWarnings?.length}
    <section class="concerns" aria-label="Future deadlines to start now">
      <h2>Start ahead of the deadline</h2>
      <p>These future deadlines need attention now. Estimates use daily capacity every calendar day; competing work may require an earlier start.</p>
      {#each checkView.startWarnings as warning (warning.taskId)}
        <article>
          <strong>{warning.title}</strong>
          <p>Due {warning.dueAt} · {warning.startBy?`Start by ${warning.startBy}`:warning.workDays===null?'Set daily capacity to calculate a start date':'Start date is outside the forecast range'}</p>
          <p>{Math.round(warning.effortMinutes/60*100)/100}h remaining{warning.workDays===null?'':` (${warning.workDays} capacity days)`} + {warning.leadDays} lead-time days + {warning.bufferDays} buffer days.</p>
          {#if warning.prerequisites.length}<p>Includes unfinished prerequisites: {warning.prerequisites.map((task:any)=>task.title).join(', ')}.</p>{/if}
          {#if warning.incompleteEstimates.length}<p>Incomplete estimates: {warning.incompleteEstimates.join(', ')}. Allow more time; update task estimates.</p>{/if}
          {#if warning.planned}<p>Already in Now. Check that enough time is allocated.</p>
          {:else if warning.otherQueueOwner}<QueueOwner name={warning.otherQueueOwner} />
          {:else}
            <form method="POST" use:enhance={resolveConcern} action="?/concern">
              <input type="hidden" name="taskId" value={warning.taskId}><input type="hidden" name="choice" value="Start">
              {@render reviewFields(warning.taskId)}
              <button class="secondary" disabled={resolvingConcern||checking}>Queue up</button>
            </form>
          {/if}
        </article>
      {/each}
    </section>
  {/if}
  {#if checkView?.concerns?.length}<section class="concerns" aria-label="Sanity check concerns"><h2>Plan suggestions</h2>{#each checkView.concerns as concern (concern.taskId)}<article><strong>{data.tasks.find((task:any)=>task.id===concern.taskId)?.title??`Task ${concern.taskId}`}</strong><p>{concern.observation}</p><p>{concern.reason}</p><div class="actions">{#each concern.choices as choice (choice)}<form method="POST" use:enhance={resolveConcern} action="?/concern"><input type="hidden" name="taskId" value={concern.taskId}><input type="hidden" name="choice" value={choice}>{@render reviewFields(concern.taskId)}<button class="secondary" disabled={resolvingConcern||checking}>{choice}</button></form>{/each}</div></article>{/each}</section>{/if}
  {/if}
  <p id="drag-instructions" class="sr-only">Press and drag to move this task. With a keyboard, press Space to pick up, arrow keys to move, Space to place, or Escape to cancel.</p><p class="sr-only" aria-live="polite">{drag.announcement}</p>
  {#if drag.error}<p class="notice error" role="alert">{drag.error}</p>{/if}
  <section class="focus-section">
    <div class="section-title"><h2>Focus</h2><span>{focus.length}/3 priorities</span></div>
    <div class:focus-grid-sequential={sequentialFocus} class:drop-target={drag.target?.section==='focus'} class:drop-invalid={drag.target?.section==='focus'&&drag.target.invalid} class="drop-section focus-grid" data-drop-section data-order-list="focus" data-section="focus" aria-busy={drag.moving}>
      {#each focus as task,index (task.key)}
        <div class="focus-item" data-drag-item data-section="focus" data-index={index} class:dragging={drag.active(task)} class:drop-before={drag.insertionIndex('focus')===index}>
          {#if sequentialFocus&&index===1}<h3 class="on-deck-heading">On deck</h3>{/if}
          <TaskCard {task} profileId={data.activeProfile.id} allTasks={data.allTasks} projects={data.projects} profiles={data.profiles} meta={data.taskMeta[task.id]} drag={drag.controls(task,index,'focus')} mode="focus" focusRole={sequentialFocus?(index===0?'now':'deck'):undefined} onWorkNow={()=>void drag.workNow(task)} workBusy={drag.moving} date={data.calendarDate} planDate={data.date}/>
        </div>
      {/each}
      {#each Array(Math.max(0,3-focus.length)) as _,slot (`empty-${focus.length+slot}`)}
        <div class="focus-item focus-slot">
          {#if sequentialFocus&&focus.length+slot===1}<h3 class="on-deck-heading">On deck</h3>{/if}
          <div class="focus-empty"><strong>{sequentialFocus&&focus.length+slot===0?'Choose what to work on now':'Room for a priority'}</strong><small>{also.length?'Choose a task from Queue':'Add a task to Focus when you’re ready'}</small></div>
        </div>
      {/each}
      <div class="drop-end-indicator" class:drop-before={drag.insertionIndex('focus')===focus.length}></div>
    </div>
  </section>
  <section class="chores-section" aria-labelledby="now-chores-heading"><div class="section-title"><h2 id="now-chores-heading">Chores</h2><a href={resolve('/chores')}>Manage chores</a></div>{#if data.dueChores.length}<ChoreDueList chores={data.dueChores} profiles={data.profiles} profileId={data.activeProfile.id} date={data.date}/>{:else}<p class="empty">No chores due for you.</p>{/if}</section>
  <section class="queue-section"><div class="section-title"><div><h2>Queue</h2></div><span>{also.length} {also.length===1?'task':'tasks'}</span></div><div class="queue-columns" aria-hidden="true"><span></span><span>Task</span><span>Project / status</span><span>Actions</span></div><div class:drop-target={drag.target?.section==='also'} class="drop-section queue-list" data-drop-section data-order-list="also" data-section="also" aria-busy={drag.moving}>{#if !also.length}<p class="empty">Nothing else planned.</p>{/if}{#each also as task,index (task.key)}<div data-drag-item data-section="also" data-index={index} class:dragging={drag.active(task)} class:drop-before={drag.insertionIndex('also')===index}><TaskCard {task} profileId={data.activeProfile.id} allTasks={data.allTasks} projects={data.projects} profiles={data.profiles} meta={data.taskMeta[task.id]} drag={drag.controls(task,index,'also')} mode="queue" date={data.calendarDate} planDate={data.date}/></div>{/each}<div class="drop-end-indicator" class:drop-before={drag.insertionIndex('also')===also.length}></div></div></section>
  {#if data.tasks.length}{#key data.activeProfile.id}<QuickAdd date={data.date} initialTitle={form?.quickAddTitle} error={form?.quickAddTitle!==undefined?form.error:undefined}/>{/key}{/if}
  {#key data.activeProfile.id}
    <CompletedTasks profileId={data.activeProfile.id} planDate={data.date} tasks={data.completedTasks} allTasks={data.allTasks} projects={data.projects} profiles={data.profiles} taskMeta={data.taskMeta} initialOpen={data.showCompleted} />
  {/key}
</section>

<style>
  .chores-section { margin-block: 1.75rem; }
  .dismiss-heading { display: flex; align-items: center; justify-content: space-between; gap: .5rem; }
  .dismiss-heading h2 { margin: 0; }
  .dismiss-check { display: flex; justify-content: flex-end; margin-block: .5rem; }
  .dismiss-check button { font-size: .8rem; min-height: 2rem; padding: .25rem .5rem; }
</style>
