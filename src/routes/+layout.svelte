<script lang="ts">
  import '../app.css';
  import SyncStatus from '$lib/components/SyncStatus.svelte';
  import MobileNavigation from '$lib/components/MobileNavigation.svelte';
  import TaskSaveGuard from '$lib/components/TaskSaveGuard.svelte';
  import { CaptureDraft, captureEditor, captureKey } from '$lib/capture-draft';
  import { TaskSaveGroup } from '$lib/task-autosave';
  import { setTaskSaves } from '$lib/task-save-context';
  import { page } from '$app/state';
  import { deserialize } from '$app/forms';
  import { invalidate, invalidateAll } from '$app/navigation';
  import { asset, resolve } from '$app/paths';
  import { tick, onMount } from 'svelte';
  import { calendarDate } from '$lib/calendar';
  import AiActivity from '$lib/components/AiActivity.svelte';
  import AiChanges from '$lib/components/AiChanges.svelte';
  import { consumeAiStream, type AiActivityEvent } from '$lib/ai-stream';
  const taskSaves=setTaskSaves(new TaskSaveGroup());
  let { data, children } = $props();
  let switchError=$state(''),switching=false;
  async function switchSettings(event:SubmitEvent){
    const form=event.target;
    if(event.defaultPrevented || page.url.pathname!=='/settings' || !(form instanceof HTMLFormElement) ||
       form.action!==location.origin+resolve('/profile'))return;
    event.preventDefault();
    if(switching)return;
    switching=true;switchError='';
    try{
      const response=await fetch(form.action,{method:'POST',body:new FormData(form),
        headers:{'x-anii-switch':'true','x-sveltekit-action':'true'},redirect:'manual'});
      if(response.type==='opaqueredirect')await invalidate('app:appearance');
      else if(!response.ok)throw Error();
      else window.dispatchEvent(new Event('anii-sync'));
    }catch{switchError='Could not switch profiles. Check your connection and try again.';}
    finally{switching=false;}
  }
  onMount(()=>{
    // Native and enhanced POST forms also belong to the displayed plan.
    function stamp(event:FormDataEvent){
      const form=event.target;
      if(!(form instanceof HTMLFormElement) || form.method!=='post' || !form.action.startsWith(location.origin+'/'))return;
      const body=event.formData;
      // Chat can stay open across a layout refresh. A decision belongs to
      // the history that supplied the message, even after a restore.
      const origin=form.closest<HTMLElement>('[data-history-plan]')?.dataset.historyPlan;
      if(!body.has('planId'))body.set('planId',origin || data.planId);
      if(!body.has('profileId'))body.set('profileId',String(data.activeProfile.id));
    }
    document.addEventListener('formdata',stamp,true);
    document.addEventListener('submit',switchSettings);
    let refreshing=false;
    async function refreshDate(){
      if(refreshing||calendarDate(data.timeZone)===data.currentDate)return;
      refreshing=true;try{await invalidateAll();}catch{/* Retry at the next date check after a connection failure. */}finally{refreshing=false;}
    }
    const timer=setInterval(()=>void refreshDate(),15_000);
    const visible=()=>{if(document.visibilityState==='visible')void refreshDate();};
    document.addEventListener('visibilitychange',visible);
    return ()=>{document.removeEventListener('submit',switchSettings);document.removeEventListener('formdata',stamp,true);clearInterval(timer);document.removeEventListener('visibilitychange',visible);};
  });
  let profileReturnTo=$derived.by(()=>{
    const url=new URL(page.url);if(url.pathname==='/calendar')url.searchParams.delete('profile');
    return `${url.pathname}${url.search}`;
  });
  let offline=$state(false);
  let chatOpen = $state(false);
  let mobileModal = $state(false);
  let chatTrigger: HTMLButtonElement;
  let chatPanel: HTMLElement;
  let messagesPanel: HTMLElement;
  let captureInput=$state<HTMLTextAreaElement>();
  const links=[['/now','Now'],['/backlog','Backlog'],['/projects','Projects'],['/chores','Chores'],['/calendar','Calendar'],['/completed','Completed']] as const;
  let messages=$state.raw<any[]>([]);
  let historyPlan=$state('');
  const messageBubbles=$derived.by(()=>{
    const groups=new Map<number,{id:number;role:string;content:string;proposals:any[]}>();
    for(const row of messages){
      let message=groups.get(row.id);
      if(!message){message={id:row.id,role:row.role,content:row.content,proposals:[]};groups.set(row.id,message);}
      if(row.proposal_id)message.proposals.push(row);
    }
    return [...groups.values()];
  });
  let retryingMessage=$state<number|null>(null);
  let retryFeedback=$state<Record<number,{error:boolean;message:string}>>({});
  let aiStarted=$state(0),aiStatus=$state(''),aiThinking=$state('');
  function activity(event:AiActivityEvent){
    if(event.type==='status'||event.type==='tool')aiStatus=event.message;
    if(event.type==='thinking')aiThinking=(aiThinking+event.text).slice(-60_000);
  }
  async function retryMessage(event:SubmitEvent){
    event.preventDefault();if(retryingMessage!==null||sending||deletingMessage!==null||historyBusy||proposalBusy)return;
    const form=event.currentTarget as HTMLFormElement,id=Number(new FormData(form).get('id'));
    retryingMessage=id;retryFeedback[id]={error:false,message:'Checking your saved message…'};
    aiStarted=Date.now();aiStatus='Connecting to AI…';aiThinking='';chatAiError='';chatStatus='';deleteStatus='';
    try{
      const response=await fetch(resolve('/chat/run'),{method:'POST',body:new FormData(form)});
      await consumeAiStream(response,event=>{
        activity(event);
        if(event.type==='error'){aiStatus='AI could not finish.';retryFeedback[id]={error:true,message:event.error.message};}
        if(event.type==='done'){aiStatus='AI finished.';retryFeedback[id]={error:false,message:event.result.proposalCount?'Review the proposed changes below.':event.result.message||'No changes suggested.'};}
      });
      await loadMessages();
    }catch(error){aiStatus='AI connection ended.';retryFeedback[id]={error:true,message:error instanceof Error?error.message:'Could not retry AI. Your message is saved.'};}
    finally{retryingMessage=null;}
  }
  let deletingMessage=$state<number|null>(null);
  let deleteError=$state('');
  let deleteStatus=$state('');
  async function removeMessage(event:SubmitEvent){
    event.preventDefault();if(deletingMessage!==null||proposalBusy||historyBusy||sending||retryingMessage!==null)return;
    const form=event.currentTarget as HTMLFormElement;
    const id=Number(new FormData(form).get('id'));
    deletingMessage=id;deleteError='';deleteStatus='';
    try{
      const response=await fetch(form.action,{method:'POST',body:new FormData(form),headers:{'x-sveltekit-action':'true'}});
      const result=deserialize(await response.text());
      if(result.type!=='success'){deleteError=result.type==='failure'?String(result.data?.error):'Could not delete the message. Try again.';return;}
      const restoreFocus=form.contains(document.activeElement);
      messages=messages.filter(message=>message.id!==id);
      deleteStatus='Message deleted. Accepted tasks are kept.';
      await tick();if(restoreFocus)captureInput?.focus({preventScroll:true});
    }catch{deleteError='Could not confirm deletion. Refresh history before retrying.';}
    finally{deletingMessage=null;}
  }
  let nextCursor=$state<number|null>(null);
  let historyBusy=$state(false);
  let historyError=$state('');
  let sending=$state(false);
  let proposalBusy=$state(false);
  let chatError=$state('');
  let chatStatus=$state('');
  let chatAiError=$state('');
  async function loadMessages(older=false){
    if(historyBusy||deletingMessage!==null)return;
    historyBusy=true;historyError='';
    const oldHeight=messagesPanel?.scrollHeight??0;
    try{
      const url=resolve('/chat/messages')+(older&&nextCursor?`?before=${nextCursor}`:'');
      const response=await fetch(url);if(!response.ok)throw new Error();
      const result=await response.json();
      if(result.planId!==data.planId || (older && result.planId!==historyPlan)){
        messages=[];nextCursor=null;historyError='The plan changed. Refresh before reviewing messages.';
        return;
      }
      historyPlan=result.planId;
      messages=older?[...result.messages,...messages]:result.messages;nextCursor=result.nextCursor;
      await tick();if(older)messagesPanel.scrollTop+=messagesPanel.scrollHeight-oldHeight;else scrollMessagesToEnd();
    }catch{historyError='Could not load chat history. Check your connection and retry.';}
    finally{historyBusy=false;}
  }
  function isActive(path:string){return path==='/projects'?page.url.pathname==='/projects'||page.url.pathname.startsWith('/projects/'):page.url.pathname===path;}
  function payload(raw: unknown) {
    try { return JSON.parse(String(raw ?? '{}')) as any; }
    catch { return {}; }
  }
  let editorId=$state('');
  let journal:CaptureDraft|undefined;
  let draftWarning=$state('');
  const capturePrefix=$derived(captureKey(data.planId,data.activeProfile.key,editorId));
  function captureDraft(input:HTMLTextAreaElement){
    editorId ||= captureEditor();
    journal=undefined;
    draftWarning='';
    const unavailable=()=>{draftWarning='Draft recovery unavailable. Keep this tab open until sent.';};
    try{
      journal=new CaptureDraft(capturePrefix,localStorage);
      input.value=journal.text;
    }catch{unavailable();}
    const save=()=>{try{journal?.update(input.value);}catch{unavailable();}};
    input.addEventListener('input',save);
    return {destroy:()=>input.removeEventListener('input',save)};
  }
  async function submitChat(event: SubmitEvent) {
    event.preventDefault();if(!captureInput||sending||deletingMessage!==null||retryingMessage!==null)return;
    const form=event.currentTarget as HTMLFormElement;
    const body=new FormData(form),input=captureInput,draft=journal,revision=draft?.revision;
    const submitted=input.value;
    body.set('actorKey',data.activeProfile.key);
    sending=true;chatError='';chatAiError='';chatStatus='';deleteStatus='';deleteError='';
    aiStarted=Date.now();aiStatus='Saving your message…';aiThinking='';
    try{
      const response=await fetch(resolve('/chat/run'),{method:'POST',body});
      await consumeAiStream(response,event=>{
        activity(event);
        if(event.type==='saved'){
          // Switching profiles and back can remount the same revision while a send is pending.
          const owner=revision && journal?.revision===revision?journal:draft;
          try{if(owner && revision)owner.saved(revision);}catch{draftWarning='Message sent. This browser could not remove its draft.';}
          if(captureInput && captureInput.value===submitted && !owner?.revision &&
            (input===captureInput || (owner && owner===journal)))captureInput.value='';
          if(body.get('planId')!==data.planId)return;
          chatStatus='Message saved.';messages=[...messages,{id:event.messageId,role:'user',content:submitted}];}
        if(event.type==='error'){aiStatus='AI could not finish.';chatAiError=event.error.message;}
        if(event.type==='done'){aiStatus='AI finished.';chatStatus=event.result.proposalCount?'Review the proposed changes before accepting.':event.result.message?'':'No changes suggested.';}
      });
      await loadMessages();
    }catch(error){aiStatus='AI connection ended.';chatError=error instanceof Error?error.message:'Could not confirm the result. Check chat history before retrying.';}
    finally{sending=false;}
  }
  async function submitProposal(event:SubmitEvent){
    event.preventDefault();if(proposalBusy||deletingMessage!==null||retryingMessage!==null)return;
    const form=event.currentTarget as HTMLFormElement;proposalBusy=true;chatError='';
    const proposalId=Number(new FormData(form).get('id'));
    const proposal=messages.find(message=>message.proposal_id===proposalId);
    const action=new URL(form.action).searchParams;
    try{
      const response=await fetch(form.action,{method:'POST',body:new FormData(form),headers:{'x-sveltekit-action':'true'}});
      const result=deserialize(await response.text());
      if(result.type==='failure'||result.type==='error'){
        chatError=result.type==='failure'?String(result.data?.error):'Could not update the proposal. Try again.';
        const revised=result.type==='failure'?result.data?.reviewRequired as {id:number;payload:string}|undefined:undefined;
        if(revised && revised.id===proposalId && proposal && historyPlan===data.planId && messages.includes(proposal)){
          // Keep the current page of history and require another deliberate acceptance.
          messages=messages.map(m=>m===proposal?{...m,payload:revised.payload}:m);
          chatStatus='';
        }else if(action.has('/accept'))await loadMessages();
        return;
      }
      if(action.has('/accept')||action.has('/reject')){
        chatStatus=action.has('/accept')?(proposal?.kind==='task_changes'?'Changes accepted.':'Task accepted.'):'Proposal dismissed.';
        chatAiError='';
        if(proposal&&retryFeedback[proposal.id])delete retryFeedback[proposal.id];
      }
      await loadMessages();await invalidateAll();
    }catch{chatError='Could not confirm the proposal update. Check your connection and refresh history before retrying.';}
    finally{proposalBusy=false;}
  }
  function switchProfile(event:Event){(event.currentTarget as HTMLSelectElement).form?.requestSubmit();}
  function syncChatMode(){mobileModal=window.matchMedia('(max-width: 48rem), (max-height: 30rem) and (pointer: coarse)').matches;}
  function scrollMessagesToEnd(){if(messagesPanel)messagesPanel.scrollTop=messagesPanel.scrollHeight;}
  async function openChat(event:MouseEvent){chatTrigger=event.currentTarget as HTMLButtonElement;syncChatMode();chatOpen=true;await tick();scrollMessagesToEnd();captureInput?.focus({preventScroll:true});void loadMessages();}
  async function closeChat(){chatOpen=false;await tick();chatTrigger?.focus();}
  function toggleChat(event:MouseEvent){if(chatOpen)void closeChat();else void openChat(event);}
  function chatKeydown(event:KeyboardEvent){
    if(!chatOpen)return;
    if(event.key==='Escape'){event.preventDefault();void closeChat();return;}
    if(!mobileModal||event.key!=='Tab')return;
    const focusable=[...chatPanel.querySelectorAll<HTMLElement>('button, textarea, input, select, a[href], summary, [tabindex]:not([tabindex="-1"])')].filter((element)=>!element.hasAttribute('disabled')&&element.tabIndex>=0&&element.getClientRects().length>0);
    if(!focusable.length){event.preventDefault();return;}
    const first=focusable[0];const last=focusable[focusable.length-1];const active=document.activeElement;
    if(event.shiftKey&&(active===first||!chatPanel.contains(active))){event.preventDefault();last.focus();}
    else if(!event.shiftKey&&(active===last||!chatPanel.contains(active))){event.preventDefault();first.focus();}
  }
</script>
<TaskSaveGuard saves={taskSaves} />
<svelte:window onkeydown={chatKeydown} onresize={()=>{if(chatOpen)syncChatMode();}} />
<svelte:head><title>ANII</title><meta name="description" content="Private local-first daily planning" /></svelte:head>
{#snippet captureIcon()}
  <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7.5 3.75h9A3.75 3.75 0 0 1 20.25 7.5v7a3.75 3.75 0 0 1-3.75 3.75H11L7.5 21v-2.75H7.5a3.75 3.75 0 0 1-3.75-3.75v-7A3.75 3.75 0 0 1 7.5 3.75Z"/><path d="M8 9h8M8 13h5"/></svg>
{/snippet}
{#snippet profilePicker(mobile=false)}
  <form method="POST" action={resolve('/profile')} class:mobile-profile={mobile} class="profile-switch">
    <input type="hidden" name="intent" value="switch"><input type="hidden" name="returnTo" value={profileReturnTo}>
    <label><span>Planning as</span><select name="profileId" aria-label="Active profile" onchange={switchProfile}>{#each data.profiles as profile (profile.id)}<option value={profile.id} selected={profile.id===data.activeProfile.id}>{profile.name}</option>{/each}</select></label>
    <noscript><button class="profile-switch-submit">Switch</button></noscript>
  </form>
{/snippet}
<div class:chat-open={chatOpen} class:theme-light={data.settings.theme==='light'} class:theme-dark={data.settings.theme==='dark'} class="shell">
  <MobileNavigation {links} inert={chatOpen&&mobileModal} {captureIcon} openCapture={openChat} />
  <aside class="rail" aria-label="Primary navigation" inert={chatOpen&&mobileModal}>
    <a class="brand" href={resolve('/now')} aria-label="ANII — Now"><img class="brand-icon" src={asset('/icons/brand.svg')} width="48" height="48" alt="" /><span class="brand-name">ANII</span></a>
    {@render profilePicker()}
    <nav>{#each links as link (link[0])}<a class:active={isActive(link[0])} aria-current={isActive(link[0])?'page':undefined} href={resolve(link[0])}>{link[1]}</a>{/each}</nav>
    <nav class="rail-bottom"><a class:active={page.url.pathname==='/settings'} href={resolve('/settings')}>Settings</a></nav>
  </aside>
  <main inert={chatOpen&&mobileModal}>{@render profilePicker(true)}<button class="chat-toggle capture-toggle" aria-label={chatOpen?'Close capture chat':'Open capture chat'} title={chatOpen?'Close capture chat':'Open capture chat'} aria-expanded={chatOpen} aria-controls="capture-chat" onclick={toggleChat}>{@render captureIcon()}</button>{#if switchError}<p class="danger" role="alert">{switchError}</p>{/if}<SyncStatus {capturePrefix} bind:offline profileId={data.activeProfile.id} />{#key data.planId}{@render children()}{/key}</main>
  <aside bind:this={chatPanel} id="capture-chat" class="chat" aria-label="Capture chat" role={mobileModal?'dialog':'complementary'} aria-modal={mobileModal&&chatOpen?'true':undefined}>
    <header><div><strong>Capture</strong><small>{offline?'Offline · drafts stay on this device':data.aiOnline?'AI ready':'AI offline · manual app available'}</small></div><button class="icon" aria-label="Close chat" onclick={closeChat}>×</button></header>
    <div bind:this={messagesPanel} data-history-plan={historyPlan} class="messages" aria-busy={historyBusy}>
      {#if chatOpen && historyPlan && historyPlan!==data.planId}
        <button class="secondary chat-history-action" onclick={()=>loadMessages()}>Reload messages for this plan</button>
      {:else if chatOpen}
      {#if historyBusy}<p role="status">Loading history…</p>{/if}
      {#if historyError}<p class="danger" role="alert">{historyError}</p><button class="secondary chat-history-action" onclick={()=>loadMessages()}>Retry history</button>{/if}
      {#if nextCursor}<button class="secondary chat-history-action" disabled={historyBusy||deletingMessage!==null} onclick={()=>loadMessages(true)}>Load older messages</button>{/if}
      {#if !historyBusy&&!historyError&&messages.length===0}<p class="muted">Send a message. Tasks change only when you accept a proposal.</p>{/if}
      {#each messageBubbles as bubble (bubble.id)}
        <article class:user={bubble.role==='user'} class:proposal={bubble.proposals.length>0}>
          <form class="message-delete" method="POST" action={`${resolve('/chat')}?/delete`} onsubmit={removeMessage}>
            <input type="hidden" name="id" value={bubble.id}>
            <button class="icon delete-trigger" disabled={deletingMessage!==null||proposalBusy||historyBusy||sending||retryingMessage!==null} aria-label="Delete message" title="Delete message and its suggestions; accepted tasks are kept" aria-busy={deletingMessage===bubble.id}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
            </button>
          </form>
          <p>{bubble.content}</p>
          {#if bubble.role==='user'&&!bubble.proposals.length}
            <form method="POST" action={`${resolve('/chat')}?/retry`} onsubmit={retryMessage}>
              <input type="hidden" name="id" value={bubble.id}>
              <button class="icon message-retry" disabled={retryingMessage!==null||sending||deletingMessage!==null||historyBusy||proposalBusy} aria-label="Retry AI" title="Retry AI" aria-busy={retryingMessage===bubble.id}>
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 7v5h-5M4 17v-5h5M6.1 6.1A8 8 0 0 1 20 12M4 12a8 8 0 0 0 13.9 5.9" /></svg>
              </button>
            </form>
          {/if}
          {#if retryFeedback[bubble.id]}<div class="chat-feedback" class:danger={retryFeedback[bubble.id].error} role={retryFeedback[bubble.id].error?'alert':'status'}>{retryFeedback[bubble.id].message}</div>{/if}
          {#each bubble.proposals as message (message.proposal_id)}
            {@const parsed=payload(message.payload)}
            {#if message.kind==='task_changes'}<AiChanges plan={parsed} />{:else}<div class="proposal-title"><small>Proposed task</small><strong>{parsed.title ?? 'Untitled proposal'}</strong>{#if parsed.details}<span>{parsed.details}</span>{/if}</div>{/if}
            {#if message.status==='pending'}<div class="actions"><form method="POST" onsubmit={submitProposal} action={`${resolve('/chat')}?/accept`}><input type="hidden" name="reviewVersion" value="3"><input type="hidden" name="reviewToken" value={parsed.reviewToken??''}><input type="hidden" name="id" value={message.proposal_id}><button disabled={proposalBusy||deletingMessage!==null||retryingMessage!==null}>{message.kind==='task_changes'?'Accept changes':'Accept'}</button></form>{#if message.kind!=='task_changes'}<details><summary>Edit</summary><form method="POST" onsubmit={submitProposal} action={`${resolve('/chat')}?/edit`} class="stack"><input type="hidden" name="id" value={message.proposal_id}><label>Title<input name="title" value={parsed.title??''} required></label><label>Details<textarea name="details" rows="2">{parsed.details??''}</textarea></label><button class="secondary" disabled={proposalBusy||deletingMessage!==null||retryingMessage!==null}>Save edit</button></form></details>{/if}<form method="POST" onsubmit={submitProposal} action={`${resolve('/chat')}?/reject`}><input type="hidden" name="id" value={message.proposal_id}><button class="secondary" disabled={proposalBusy||deletingMessage!==null||retryingMessage!==null}>Dismiss</button></form></div>{:else}<small>{message.status}{message.result_id?` · task #${message.result_id}`:''}</small>{/if}
          {/each}
        </article>
      {/each}
      {/if}
    </div>
    <form class="composer" method="POST" action={`${resolve('/chat')}?/send`} onsubmit={submitChat}><AiActivity busy={sending||retryingMessage!==null} startedAt={aiStarted} status={aiStatus} thinking={aiThinking} />{#if deleteError}<p class="chat-feedback danger" role="alert">{deleteError}</p><button type="button" class="secondary" disabled={historyBusy||deletingMessage!==null} onclick={()=>loadMessages()}>Refresh history</button>{/if}{#if deleteStatus}<p class="chat-feedback muted" role="status">{deleteStatus}</p>{/if}<label for="capture">Message</label>{#key data.planId+data.activeProfile.key}<textarea use:captureDraft bind:this={captureInput} id="capture" name="content" rows="3" required readonly={sending} placeholder="Write anything…"></textarea>{/key}{#if draftWarning}<p role="alert" class="danger">{draftWarning}</p>{/if}<button disabled={offline||sending||historyBusy||deletingMessage!==null||retryingMessage!==null}>{sending?'Working…':chatError?'Retry send':'Send'}</button>{#if chatStatus}<p class="chat-feedback muted" role="status">{chatStatus}</p>{/if}{#if chatAiError}<p class="chat-feedback danger" role="alert">{chatAiError}</p>{/if}{#if chatError}<p class="chat-feedback danger" role="alert">{chatError}</p><button type="button" class="secondary" disabled={historyBusy} onclick={()=>loadMessages()}>Refresh history</button>{/if}</form>
  </aside>

</div>
