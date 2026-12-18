<script lang="ts">
  import { enhance } from '$app/forms';
  import { getTaskSaves } from '$lib/task-save-context';
  import { resolve } from '$app/paths';
  import TaskOrderList from '$lib/components/TaskOrderList.svelte';
  import TaskCard from '$lib/components/TaskCard.svelte';
  import QuickAdd from '$lib/components/QuickAdd.svelte';
  import ProjectEditor from '$lib/components/ProjectEditor.svelte';
  import { durationEstimateLabel, projectTone } from '$lib/presentation/task';
  const taskSaves=getTaskSaves();
  let changing=$state(false);
  let {data,form}=$props();
  let active=$derived(data.tasks.filter((task:any)=>task.state==='open'));
  let closed=$derived(data.tasks.filter((task:any)=>task.state==='completed'));
</script>
<svelte:head><title>{data.project.name} · Projects · ANII</title></svelte:head>
<section class={`page wide project-detail project-accent-${projectTone(data.project.id)}`}>
  <header class="page-header"><div class="project-heading"><p class="eyebrow"><a href={resolve('/projects')}>Projects</a></p><div class="project-name-row"><h1>{data.project.name}</h1><ProjectEditor project={data.project} /></div></div>
    <form method="POST" action="?/complete" class="project-completion" data-flush-task-saves use:enhance={async({cancel,formElement})=>{
      // Keep the intended transition and its observed version through a Task refresh.
      if(changing){cancel();return;}
      changing=true;
      if(taskSaves.pending && (!await taskSaves.flush() || !formElement.isConnected)){
        cancel();changing=false;return;
      }
      return async({update})=>{
        try{await update();}finally{changing=false;}
      };
    }}>
      <input type="hidden" name="stateVersion" value={String(data.project.stateVersion??0)}>
      <input type="hidden" name="planId" value={data.planId}>
      <input type="hidden" name="completed" value={data.project.state==='archived'?'false':'true'}>
      <button disabled={changing}>{data.project.state==='archived'?'Reopen project':'Mark complete'}</button>
    </form>
  </header>
  {#if data.project.state==='archived'}<p class="notice">Completed project. Reopen it to add tasks.</p>{/if}
  {#if form?.error&&form?.quickAddTitle===undefined}<p class="notice error" role="alert">{form.error}</p>{/if}
  <dl class="project-detail-stats"><div><dt>Tasks</dt><dd>{data.project.open_count}</dd></div><div><dt>Remaining estimate</dt><dd>{durationEstimateLabel(data.project.remaining_minutes,Boolean(data.project.remaining_open_ended))}</dd></div><div><dt>Blocked</dt><dd>{data.project.blocked_count}</dd></div><div><dt>Completed</dt><dd>{data.project.completed_count}</dd></div>{#if data.project.unestimated_count}<div><dt>Unestimated</dt><dd>{data.project.unestimated_count}</dd></div>{/if}</dl>
  <div class="section-title"><h2>Tasks</h2><span>{active.length}</span></div>
  {#if active.length}<TaskOrderList tasks={active} listId={`project-${data.project.id}`} label={data.project.name}>
    {#snippet children(task,drag)}<TaskCard {task} {drag} profileId={data.activeProfile.id} date={data.calendarDate} planDate={data.date} allTasks={data.allTasks} projects={data.projects} profiles={data.profiles} meta={data.taskMeta[task.id]} planningControls={false} nowAction="?/plan" inNow={data.plannedTaskIds.includes(task.id)}/>{/snippet}
  </TaskOrderList>{:else}<p class="empty">No open tasks carry this project label.</p>{/if}
  {#if closed.length}<details class="closed-tasks"><summary>Completed ({closed.length})</summary><div class="task-list">{#each closed as task (task.key)}<TaskCard {task} profileId={data.activeProfile.id} date={data.calendarDate} planDate={data.date} allTasks={data.allTasks} projects={data.projects} profiles={data.profiles} meta={data.taskMeta[task.id]} planningControls={false}/>{/each}</div></details>{/if}
  {#if data.project.state==='active'}
  {#key data.project.id}
    <QuickAdd parent={data.project} initialTitle={form?.quickAddTitle} error={form?.quickAddTitle!==undefined?form.error:undefined}/>
  {/key}
  {/if}
</section>

<style>
  .page-header { flex-direction: row; flex-wrap: wrap; align-items: flex-end; }
  .project-heading { flex: 1; min-width: 0; }
  .project-completion { flex: none; margin-left: auto; }
  .project-completion button { white-space: nowrap; }
  .project-name-row { position: relative; display: flex; align-items: center; gap: .25rem; }
  h1 { min-width: 0; margin-bottom: 0; overflow-wrap: anywhere; }
</style>
