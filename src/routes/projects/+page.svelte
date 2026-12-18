<script lang="ts">
  import { projectCompletionLabel } from '$lib/domain/project-history';
  import { untrack } from 'svelte';
  import { afterNavigate } from '$app/navigation';
  import { resolve } from '$app/paths';
  import QuickAdd from '$lib/components/QuickAdd.svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import ProjectEditor, { type RenameDraft } from '$lib/components/ProjectEditor.svelte';
  import { durationEstimateLabel, projectTone } from '$lib/presentation/task';
  let {data,form}=$props();
  // A data refresh after Save must leave the renamed project visible.
  let expanded=$state(untrack(()=>data.showCompleted));
  afterNavigate(({from,to})=>{
    // The offline shell has no previous URL on its initial navigation.
    if(from?.url?.searchParams.get('showCompleted')!==to?.url?.searchParams.get('showCompleted'))
      expanded=data.showCompleted;
  });
  const drafts=new SvelteMap<string|number,RenameDraft>();
</script>
<svelte:head><title>Projects · ANII</title></svelte:head>
{#snippet projectCard(project:import('$lib/server/repository').ProjectView)}
        <article class={`project-card project-accent-${projectTone(project.id)}`}>
          <a class="project-card-link" href={resolve(`/projects/${project.id}`)} aria-labelledby={`project-title-${project.id}`}></a>
          <div class="project-card-heading">
            <h2 id={`project-title-${project.id}`}>{project.name}</h2>
            <ProjectEditor {project} {drafts} onrestore={()=>{if(project.state==='archived')expanded=true;}} />
          </div>
          <dl class="project-stats">
            <div><dt>Tasks</dt><dd>{project.open_count}</dd></div>
            <div><dt>Remaining time</dt><dd>{durationEstimateLabel(project.remaining_minutes,Boolean(project.remaining_open_ended))}</dd></div>
          </dl>
          {#if project.state==='archived'}<p class="project-completed-date">Completed {projectCompletionLabel(project)}</p>
          {:else if project.next_task}<p class="project-next"><span>Next</span>{project.next_task}</p>{/if}
        </article>
{/snippet}
<section class="page wide">
  <header class="page-header"><div><p class="eyebrow">Labels that gather related tasks</p><h1>Projects</h1></div></header>
  {#if form?.error&&form?.projectName===undefined}<p class="notice error" role="alert">{form.error}</p>{/if}
  {#if data.projects.length}
    <div class="card-grid">
      {#each data.projects as project (project.id)}
        {@render projectCard(project)}
      {/each}
    </div>
  {:else}<p class="empty">No active projects.</p>{/if}
  {#if data.completedProjects.length}
    <details class="completed-projects" bind:open={expanded}>
      <summary><span class="show-label">Show {data.completedProjects.length} completed {data.completedProjects.length===1?'project':'projects'}</span><span class="hide-label">Hide completed projects</span></summary>
      <div class="card-grid">{#each data.completedProjects as project (project.id)}{@render projectCard(project)}{/each}</div>
    </details>
  {/if}
  <QuickAdd project initialTitle={form?.projectName} error={form?.projectName!==undefined?form.error:undefined} />
</section>

<style>
  .completed-projects { margin-block: 1.5rem; }
  .completed-projects > summary { cursor: pointer; min-height: 2.75rem; color: var(--muted); font-size: .875rem; }
  .hide-label { display: none; }
  .completed-projects[open] > summary .show-label { display: none; }
  .completed-projects[open] > summary .hide-label { display: inline; }
  .project-completed-date { margin: 0; color: var(--muted); font-size: .85rem; }

  /* Contain elevated card links and pencils below the sticky creation form. */
  .card-grid { isolation: isolate; }
  .project-card { position: relative; grid-template-columns: minmax(0, 1fr); gap: 1rem; }
  .project-card-heading { position: relative; display: flex; align-items: center; gap: .25rem; min-width: 0; }
  .project-card-link { position: absolute; inset: 0; z-index: 1; border-radius: 8px; }
  .project-card-link:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
  .project-card:has(.project-card-link:hover), .project-card:has(.project-card-link:focus-visible) { background: var(--accent-fill); box-shadow: 0 3px 10px rgb(0 0 0 / .08); }
  .project-card-link { cursor: pointer; }
  .project-card-heading :global(.project-name-editor > summary) { position: relative; z-index: 2; }
  /* An open editor must reserve space before the sticky creation form. */
  .project-card-heading:has(:global(.project-name-editor[open])) { display: block; }
  .project-card-heading:has(:global(.project-name-editor[open])) h2 { margin-inline-end: 3rem; }
  .project-card-heading :global(.project-name-editor[open] > summary) { position: absolute; inset-inline-end: 0; top: 0; }
  .project-card-heading :global(.project-name-editor[open] > .project-name-panel) { position: relative; top: auto; margin-top: 1rem; }
  .project-card h2 { min-width: 0; margin: 0; overflow-wrap: anywhere; }
  .project-stats { grid-template-columns: minmax(0, 1fr); gap: .5rem; }
  .project-stats > div { display: flex; align-items: baseline; justify-content: space-between; gap: 1rem; }
  .project-stats dt { font-size: .88rem; font-weight: 400; letter-spacing: normal; text-transform: none; }
  .project-stats dd { margin: 0; text-align: right; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
  .project-next { margin: 0; overflow-wrap: anywhere; }
</style>
