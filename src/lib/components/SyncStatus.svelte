<script lang="ts">
  import { onMount } from 'svelte';
  import { dev } from '$app/environment';
  import { invalidate, invalidateAll } from '$app/navigation';
  import { page } from '$app/state';
  import { localRevision, resetVersion, discardQuarantine } from '$lib/offline/revision';
  import { synchronize } from '$lib/offline/web';
  import { review, resolvePending } from '$lib/offline/commands';
  import { unmatchedDraftKeys } from '$lib/task-autosave';
  import { outgoing } from '$lib/offline/engine';
  import { read, transaction, randomId } from '$lib/offline/store';

  let {profileId,capturePrefix,offline=$bindable(false)}:{profileId:number;capturePrefix:string;offline?:boolean}=$props();
  let durable=$state(false),profilePending=$state(false),pulling=$state(0);
  let expectedReset='',settingsRevision='';
  let enabled=$state(false),busy=$state(false),synced=$state(0),changedServer=$state(false);
  let work=$state<ReturnType<typeof review>>([]),problem=$state('');
  let dialog=$state<HTMLDialogElement>();
  let timer:ReturnType<typeof setTimeout>,failures=0,again=false,closed=false;
  let channel:BroadcastChannel|undefined;
  const conflicts=$derived(work.filter(w=>w.problem).length);
  const label=$derived(changedServer?'Server changed':conflicts?conflicts+' to review':
    (offline?'Offline':!durable?'Online only':busy||pulling?'Syncing…':profilePending?'Profile pending':failures?'Sync delayed':synced?'Synced':'Preparing…')+(work.length?' · '+work.length+' pending':''));
  async function status(refresh=false){
    const s=await read();
    const edits=new Map(work.filter(item=>item.problem).map(item=>[item.id,item]));
    work=s?review(s).map(item=>{
      const previous=edits.get(item.id);
      return item.editable!==undefined&&previous?.editable!==undefined&&previous.canCopy===item.canCopy&&(!(item.canCopy||item.collision)||previous.version===item.version)?{...item,editable:previous.editable}:item;
    }):[];synced=s?.synced??0;changedServer=!!s?.quarantine;
    expectedReset=s?.quarantine?resetVersion(s):'';
    profilePending=!!s?.profileDirty;
    if(refresh && !closed && s){
      const revision=localRevision(s);
      if(page.url.pathname==='/settings'){
        // Only re-run the layout loader. The settings form owns unsaved fields.
        if(!s.profileDirty && (settingsRevision!==revision || profileId!==s.profileId)){
          await invalidate('app:appearance');
          settingsRevision=revision;
        }
      }else if((page.data as {localRevision?:string}).localRevision!==revision){
        await invalidateAll();
      }
    }
    return !!(s&&outgoing(s));
  }
  function publish(){
    channel?.postMessage('updated');
    if(!channel)navigator.serviceWorker.controller?.postMessage('anii-published');
  }
  async function sync(){
    if(busy){again=true;return;}
    if(closed||!durable)return;
    clearTimeout(timer);busy=true;
    try{
      await status(true);
      if(changedServer)return;
      await synchronize(profileId,()=>{
        publish();
        void status(true).catch(()=>{again=true;});
      });
      offline=false;
      again=await status(true)||again;
      failures=profilePending?failures+1:0;
      problem=profilePending?'Profile saved locally. Waiting for the server to confirm it.':'';
    }catch(e){
      offline=!navigator.onLine;failures++;
      problem=synced?'Changes on this device will sync when the server is available.':(e instanceof Error?e.message:'Sync failed. Connect to download your plan.');
    }finally{
      busy=false;
      if(!closed&&!changedServer)timer=setTimeout(sync,again?500:failures?Math.min(60000,1000*2**Math.min(failures,6))+Math.random()*500:30000);
      again=false;
    }
  }
  async function resolve(item:ReturnType<typeof review>[number],choice:string,text=item.editable){
    try{
      await transaction(s=>{
        if(!s)throw Error('Missing local plan.');
        resolvePending(s,item.id,choice,randomId(),text,item.version,randomId);
        return {state:s,result:null};
      });
      publish();await status(true);await sync();
    }catch(e){problem=e instanceof Error?e.message:'Unable to resolve this change.';}
  }
  let olderDrafts=$state<string[]>([]);
  function openStatus(){
    try{olderDrafts=unmatchedDraftKeys(localStorage,page.data.planId,page.data.activeProfile.key,capturePrefix);}
    catch{olderDrafts=[];}
    dialog?.showModal();
  }
  function exportFile(filename:string,contents:unknown){
    const file=URL.createObjectURL(new Blob([JSON.stringify(contents,null,2)],{type:'application/json'}));
    const link=document.createElement('a');link.href=file;link.download=filename;link.click();
    setTimeout(()=>URL.revokeObjectURL(file),30000);
  }
  async function download(){
    const s=await read();
    exportFile('anii-unsynced.json',{identity:s?.identity,pending:s?.pending});
  }
  function exportDrafts(){
    try{
      const drafts=olderDrafts.map(key=>{
        const raw=localStorage.getItem(key);
        try{return {key,draft:JSON.parse(raw??'null')};}catch{return {key,draft:raw};}
      });
      exportFile('anii-older-drafts.json',drafts);
    }catch{problem='Could not read older drafts from this browser.';}
  }
  async function reset(){
    const expected=expectedReset;
    try{
      const {result}=discardQuarantine(await read(),expected);
      exportFile('anii-unsynced.json',result);
      if(!confirm('Verify that anii-unsynced.json was saved. Discard pending changes and download the new plan?'))return;
      // Another tab may have written changes while the download was being checked.
      await transaction(s=>discardQuarantine(s,expected));
      publish();location.reload();
    }catch(error){
      await status(true);
      problem=error instanceof Error?error.message:'Could not reset the local plan.';
      publish();
    }
  }
  onMount(()=>{
    if(dev)return;
    enabled=true;
    offline=!navigator.onLine;
    function resume(){if(!document.hidden){offline=!navigator.onLine;void sync();}}
    function disconnected(){offline=true;if(durable)void status();}
    function local(event:MessageEvent){
      if(event.data==='anii-pulling')pulling++;
      if(event.data==='anii-pulled'||event.data==='anii-retry'){
        void status(true).finally(()=>{pulling=Math.max(0,pulling-1);});
        if(event.data==='anii-retry')void sync();
      }
      if(event.data==='anii-published')void status(true);
      // A peer already committed to IndexedDB. Show its edits and Profile
      // immediately, even while the current network request is stalled.
      if(event.data==='anii-refresh' && busy)void status(true).catch(()=>{again=true;});
      if(event.data==='anii-refresh'||event.data==='anii-change')void sync();
    }
    if('BroadcastChannel' in window){
      channel=new BroadcastChannel('anii-plan');
      channel.onmessage=()=>{if(durable)void status(true).then(()=>{if(!synced)void sync();});};
    }
    navigator.serviceWorker?.addEventListener('message',local);
    window.addEventListener('online',resume);
    window.addEventListener('offline',disconnected);
    window.addEventListener('anii-sync',resume);
    document.addEventListener('visibilitychange',resume);
    void navigator.serviceWorker?.ready.then(async()=>{
      if(closed)return;
      try{await read();}catch{problem='Local storage is unavailable. Check browser permissions and available space.';return;}
      durable=true;
      void navigator.storage?.persist?.().catch(()=>{});
      void sync();
    });
    return ()=>{
      closed=true;clearTimeout(timer);channel?.close();
      navigator.serviceWorker?.removeEventListener('message',local);
      window.removeEventListener('online',resume);window.removeEventListener('offline',disconnected);
      window.removeEventListener('anii-sync',resume);document.removeEventListener('visibilitychange',resume);
    };
  });
</script>

{#if enabled}
  <button class="sync-status secondary" class:issue={conflicts||offline||changedServer} onclick={openStatus} aria-label={'Sync status · '+label}>{label}</button>
  <dialog bind:this={dialog} aria-labelledby="sync-title">
    <div class="actions"><h2 id="sync-title">Sync status</h2><button class="secondary" onclick={()=>dialog?.close()}>Close</button></div>
    {#if !durable}
      <p>Offline saves are unavailable. Keep a connection while saving. Offline access requires browser storage and a service worker over HTTPS or localhost.</p>
    {:else}
    <p>{synced?'Last synced '+new Date(synced).toLocaleString():'Connect to download your plan.'}</p>
    <p>Shared plans are stored on this device for offline access. AI and server settings require a connection.</p>
    {/if}
    {#if changedServer}<p role="alert">The server or its database changed. Pending edits are kept here and won’t be sent to the new plan.</p>{/if}
    {#if problem}<p role="alert">{problem}</p>{/if}
    <div class="actions">
      {#if changedServer}<button class="secondary" onclick={reset}>Reset local plan</button>{:else}<button disabled={busy||!durable} onclick={sync}>Sync now</button>{/if}
      {#if work.length}<button class="secondary" onclick={download}>Export pending changes</button>{/if}
    </div>
    {#if olderDrafts.length}
      <p>This browser has older drafts that can’t be matched safely to this plan. The export may contain private notes.</p>
      <button class="secondary" onclick={exportDrafts}>Export older drafts</button>
    {/if}
    {#each work as item (item.id)}
      <article>
        <strong>{item.title}</strong><p>{item.person} · {item.problem||(item.waiting?'Waiting for an earlier change':'Saved on this device')}</p>
        {#if item.problem&&!changedServer}
          <h3>Original</h3><pre>{item.base}</pre>
          <h3>On this device</h3><pre>{item.local}</pre>
          <h3>On server</h3><pre>{item.server}</pre>
          {#if item.editable!==undefined}<label>Edit result<textarea bind:value={item.editable}></textarea></label>{/if}
          <div class="actions">
            {#if item.profileChoice}
              {@const choice = item.profileChoice}
              {#key item.version}
              <form onsubmit={(event)=>{event.preventDefault();void resolve(item,choice.role,new FormData(event.currentTarget).get('profile') as string);}}>
                <select aria-label={choice.label} name="profile" required>
                  <option value="">{item.canCopy ? choice.label : 'Choose a Profile'}</option>
                  {#each choice.options as option (option.key)}
                    <option value={option.key}>{option.name}</option>
                  {/each}
                </select>
                <button>{item.canCopy ? 'Save as new' : choice.label}</button>
              </form>
              {/key}
              <button class="secondary" onclick={()=>resolve(item,'server')}>Discard change</button>
            {:else if item.collision}
              {#if item.collision.reuse}
                <button onclick={()=>resolve(item,'reuse',item.collision?.reuse)}>Use existing “{item.collision.name}”</button>
              {/if}
              <button onclick={()=>resolve(item,'mine')}>Create with edited name</button>
              <button class="secondary" onclick={()=>resolve(item,'server')}>{item.collision.count?'Discard local project and labels, keep tasks':'Discard local project'}</button>
            {:else if item.projectOptions}
              <button onclick={()=>resolve(item,'rehome','')}>Save without project</button>
              {#if item.projectOptions.length}
                {#key item.version}
                <form onsubmit={(event)=>{event.preventDefault();void resolve(item,'rehome',new FormData(event.currentTarget).get('project') as string);}}>
                  <select aria-label="Replacement project" name="project" required>
                    <option value="">Choose a project</option>
                    {#each item.projectOptions as option (option.key)}
                      <option value={option.key}>{option.name}</option>
                    {/each}
                  </select>
                  <button>Save in project</button>
                </form>
                {/key}
              {/if}
            {:else}
              {#if item.canRetry}
                <button onclick={()=>resolve(item,item.canCopy?'copy':'mine')}>{item.canCopy?'Save as new':item.verb==='deleteTask'?'Delete task':item.verb==='deleteProject'?'Delete project':'Keep mine'}</button>
              {/if}
              <button class="secondary" onclick={()=>resolve(item,'server')}>Use server</button>
            {/if}
          </div>
        {/if}
      </article>
    {/each}
  </dialog>
{/if}
<style>
  .sync-status { display:block; font-size:.76rem; min-height:1.85rem; margin:0 0 .5rem; padding:.25rem .65rem; border-radius:2rem; color:var(--muted); }
  article form { display:flex; flex-wrap:wrap; gap:.5rem; min-width:0; }
  article select { max-width:100%; }
  .issue { color:var(--orange); background:var(--orange-fill); }
  dialog { max-width:min(32rem,94vw); max-height:85dvh; overflow:auto; background:var(--canvas); color:var(--text); border:1px solid var(--border); border-radius:1rem; padding:1.2rem; }
  dialog::backdrop { background:#0007; }
  article { border-top:1px solid var(--border); margin-top:1rem; padding-top:1rem; overflow-wrap:anywhere; }
  pre { white-space:pre-wrap; font:inherit; color:var(--muted); }
  .actions { display:flex; gap:.6rem; flex-wrap:wrap; align-items:center; margin:.6rem 0; justify-content:space-between; }
</style>
