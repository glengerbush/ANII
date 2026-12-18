<script lang="ts">
  import type { Snippet } from 'svelte';
  import { taskDrag, type DragControls } from '$lib/task-drag.svelte';

  let {tasks,listId,label,fields={},children}:{tasks:any[];listId:string;label:string;fields?:Record<string,string>;children:Snippet<[any,DragControls]>}=$props();
  const drag = taskDrag(() => ({ kind: 'list', tasks, listId, label, fields }));
  const insertionIndex = $derived(drag.insertionIndex());
</script>
<p id={`order-help-${listId}`} class="sr-only">Drag to reorder. With a keyboard, press Space to pick up, up and down arrows to move, Space to place, or Escape to cancel.</p>
<p class="sr-only" role="status">{drag.announcement}</p>
{#if drag.moving}<p class="muted" role="status">Saving order…</p>{/if}
{#if drag.error}<p class="notice error" role="alert">{drag.error}</p>{/if}
<div class="task-list" data-order-list={listId} aria-busy={drag.moving}>
  {#each tasks as task,index (task.key)}
    <div data-drag-item data-index={index} class:dragging={drag.active(task)} class:drop-before={insertionIndex===index}>
      {@render children(task,drag.controls(task,index))}
    </div>
  {/each}
  <div class="drop-end-indicator" class:drop-before={insertionIndex===tasks.length}></div>
</div>
