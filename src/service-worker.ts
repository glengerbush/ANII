/// <reference lib="webworker" />
import { build, files, version } from '$service-worker';
import { stringify } from 'devalue';
import { checkPlan, planId, ProfileChangedError } from './lib/domain/plan-identity';
import { calendarDate } from './lib/calendar';
import { synchronize } from './lib/offline/web';
import { localRevision } from './lib/offline/revision';
import { singleValueForm } from './lib/domain/form-fields';
import { taskOperation } from './lib/domain/task-intent';
import { save } from './lib/offline/commands';
import { snapshot } from './lib/offline/views';
import { randomId, read, transaction } from './lib/offline/store';
import type { Replica, Row } from './lib/offline/plan';

const sw = globalThis as unknown as ServiceWorkerGlobalScope;
const cacheName = 'anii-shell-' + version,
  shell = '/offline-shell';
const assets = new Set([...build, ...files, shell]);
sw.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(cacheName);
      await cache.addAll([...assets]);
      await read();
    })(),
  );
});
sw.addEventListener('activate', (event) =>
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys())
        if (name.startsWith('anii-shell-') && name !== cacheName) await caches.delete(name);
      await sw.clients.claim();
    })(),
  ),
);
function rendered(state: Replica, view: string, query: Row) {
  const { data, redirect, ...layout } = snapshot(state, calendarDate(state.timeZone), view, query);
  if (redirect) return Response.json({ type: 'redirect', location: '/' + redirect });
  const node = (value: Row) => ({
    type: 'data',
    data: JSON.parse(stringify(value)),
    uses: { url: 1, params: ['id'] },
  });
  return Response.json(
    { type: 'data', nodes: [node({...layout,localRevision:localRevision(state)}), node(data)] },
    { headers: { 'cache-control': 'no-store' } },
  );
}
function actionResponse(data: Row, ok = true) {
  return Response.json(
    { type: ok ? 'success' : 'failure', status: ok ? 200 : 400, data: stringify(data) },
    { status: ok ? 200 : 400 },
  );
}
async function handle(
  request: Request,
  url: URL,
  view: string,
  query: Row,
  action: string,
  dataRoute: boolean,
  sourceId: string,
) {
  let state;
  try {
    state = await read();
  } catch {
    const error = 'Unable to open the local plan. Check available storage and retry.';
    if (request.method==='POST' && request.mode!=='navigate') return actionResponse({error},false);
    return new Response(error,{status:503});
  }
  if (!state) {
    try {
      return await fetch(request);
    } catch {
      return new Response('Connect once to download your ANII plan, then reload.', { status: 503 });
    }
  }
  if (request.method === 'GET') {
    if (view === '') return Response.redirect(new URL('/now', url), 307);
    if (dataRoute) {
      try {
        return rendered(state, view, query);
      } catch {
        return Response.json({ message: 'Unable to read the local plan. Try refreshing.' }, { status: 503 });
      }
    }
    return (await (await caches.open(cacheName)).match(shell)) ?? fetch(request);
  }
  const native = request.mode === 'navigate';
  try {
    const form = await request.clone().formData();
    const fields = (taskOperation(view, action) || view === 'project' || view === 'projects') ? singleValueForm(form) : Object.fromEntries(form) as Record<string, string>;
    if(view==='profile' && !Object.values(state.records).some(
      (r)=>r.kind==='profiles' && r.value?.id===Number(fields.profileId)))
      await synchronize(state.profileId);
    const result = await transaction((current) => {
      if (!current) throw Error('Plan unavailable. Connect again.');
      if (view === 'profile') {
        checkPlan(fields.planId, planId(current.identity));
        if (
          !Object.values(current.records).some(
            (r) => r.kind === 'profiles' && r.value?.id === Number(fields.profileId),
          )
        )
          throw Error('Invalid profile.');
        current.profileId = Number(fields.profileId);
        current.profileDirty = true;
        return { state: current, result: { success: true } as Row };
      }
      const result = save(current, {
        view,
        query,
        fields,
        action,
        profileId: current.profileId,
        day: calendarDate(current.timeZone),
        ids: Array.from({ length: 5 }, randomId),
      });
      return { state: current, result };
    });
    for (const client of await sw.clients.matchAll())
      client.postMessage(client.id === sourceId ? 'anii-change' : 'anii-refresh');
    if (!native) return actionResponse(result);
    if (view === 'profile') {
      const to = new URL(fields.returnTo || '/now', url);
      return Response.redirect(to.origin === url.origin ? to : new URL('/now', url), 303);
    }
    if (action === 'delete' && view === 'project') return Response.redirect(new URL('/projects', url), 303);
    url.searchParams.delete('/' + action);
    return Response.redirect(url, 303);
  } catch (e) {
    const error = e instanceof Error ? e.message : 'Could not save on this device.';
    if (!native) return actionResponse({ error, profileChanged: e instanceof ProfileChangedError }, false);
    return new Response(error + ' Go back to review the change.', {
      status: 400,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
}
sw.addEventListener('message',event=>{
  if(event.data==='anii-published')event.waitUntil(notify('anii-published'));
});
async function notify(message:string) {
  for(const client of await sw.clients.matchAll()) client.postMessage(message);
}

// Online-only actions bypass the outbox. Hold their enhanced response until
// the worker can serve the corresponding revision to SvelteKit's invalidation.
async function onlineAction(request:Request) {
  const response=await fetch(request);
  const revision=response.headers.get('X-ANII-Revision');
  if(!revision || !response.ok)return response;
  await notify('anii-pulling');
  let refreshed=false;
  try{
    const target=JSON.parse(revision);
    const state=await read();
    if(!state) return response;
    await synchronize(state.profileId,()=>{void notify('anii-published');});
    const next=await read();
    refreshed=!!next && planId(next.identity)===planId(target) && next.cursor>=target.cursor;
  }catch{
    // The server mutation already succeeded. Never invite a second submission.
  }finally{
    await notify(refreshed?'anii-pulled':'anii-retry');
  }
  return response;
}

sw.addEventListener('fetch', (event) => {
  const request = event.request,
    url = new URL(request.url);
  if (url.origin !== sw.location.origin) return;
  if (request.method === 'GET' && assets.has(url.pathname)) {
    event.respondWith(caches.open(cacheName).then(async (c) => (await c.match(url.pathname)) ?? fetch(request)));
    return;
  }
  const dataRoute = url.pathname.endsWith('/__data.json');
  const path = url.pathname.replace(/\/__data\.json$/, '').replace(/^\//, '');
  if(request.method==='POST' && request.headers.has('x-sveltekit-action') &&
    (path==='settings'||(path==='chat'&&url.searchParams.has('/accept'))||
      (path==='now'&&url.searchParams.has('/concern')))) {
    event.respondWith(onlineAction(request));
    return;
  }
  const match = /^(now|backlog|projects|chores|completed|calendar|profile|projects\/(\d+)|)$/.exec(path);
  if (!match) return;
  const view = match[2] ? 'project' : path;
  const query = Object.fromEntries(url.searchParams);
  if (match[2]) query.id = match[2];
  const action =
    Object.keys(query)
      .find((k) => k.startsWith('/'))
      ?.slice(1) ?? '';
  if (request.method === 'POST') {
    // Browsers add Origin and Sec-Fetch headers after dispatch to the worker.
    // Accept controlled requests from our own page only.
    const source = request.headers.get('origin') || request.referrer;
    if (
      !source?.startsWith(url.origin + '/') &&
      source !== url.origin &&
      !request.headers.has('x-sveltekit-action')
    )
      return;
    if (
      (view === 'profile' && request.mode !== 'navigate' && !request.headers.has('x-anii-switch')) ||
      (view !== 'profile' && (!action || ['concern', 'sanity'].includes(action)))
    )
      return;
  } else if (request.method !== 'GET' || (!dataRoute && request.mode !== 'navigate') || view === 'profile') return;
  event.respondWith(handle(request, url, view, query, action, dataRoute, event.clientId));
});
