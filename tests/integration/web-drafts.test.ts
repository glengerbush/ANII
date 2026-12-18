import { expect, test } from 'vitest';
import { CaptureDraft, captureKey } from '$lib/capture-draft';
import { taskDraftKey, unmatchedDraftKeys } from '$lib/task-autosave';
import { profileKey } from '$lib/server/profiles';
import { createProfile, currentPlanId } from '$lib/server/repository';
import { database } from '$lib/server/db';
import { POST as send } from '../../src/routes/chat/run/+server';

test('capture reload isolates tabs, actors and plans; an old acknowledgement keeps newer text', () => {
  const values = new Map<string,string>();
  const storage = {
    get length(){ return values.size; }, key:(i:number)=>[...values.keys()][i]??null,
    getItem:(key:string)=>values.get(key)??null, setItem:(key:string,value:string)=>values.set(key,value),
    removeItem:(key:string)=>values.delete(key),
  };
  const first = captureKey('server/current','actor','tabA');
  const second = captureKey('server/current','actor','tabB');
  const a = new CaptureDraft(first,storage);
  const b = new CaptureDraft(second,storage);
  a.update('From A');
  b.update('From B');
  const submitted = a.revision;
  expect(new CaptureDraft(first,storage).text).toBe('From A');
  expect(new CaptureDraft(captureKey('server/new','actor','tabA'),storage).text).toBe('');
  expect(new CaptureDraft(captureKey('server/current','peer','tabA'),storage).text).toBe('');
  a.update('Newer');
  a.saved(submitted);
  expect(new CaptureDraft(first,storage).text).toBe('Newer');
  expect(new CaptureDraft(second,storage).text).toBe('From B');
  storage.setItem('anii:capture:1','Legacy');
  const peerTask = taskDraftKey('server/current','task','peer');
  storage.setItem(peerTask,'Other profile');
  expect(unmatchedDraftKeys(storage,'server/current','actor',first)).toEqual([b.revision,'anii:capture:1',peerTask]);
  a.saved(a.revision);
  expect(new CaptureDraft(first,storage).text).toBe('');
});

test('Send validates the originating profile before saving any message', async () => {
  const peer = createProfile('Peer');
  const actor = profileKey(1);
  expect(actor).toMatch(/^[0-9a-f]{32}$/);
  const content = 'Stale capture';
  for(const [cookie,actorKey] of [['1',profileKey(peer)],[String(peer),actor]]) {
    const request = new Request('http://localhost/chat/run',{
      method:'POST', body:new URLSearchParams({actorKey,profileId:'1',planId:currentPlanId(),content}),
    });
    const result = await send({ request,cookies:{ get:()=>cookie } } as any);
    expect(result.status).toBe(400);
    expect(await result.json()).toMatchObject({error:expect.stringMatching(/profile changed/i)});
  }
  expect(database.sqlite.prepare('SELECT id FROM messages WHERE content=?').get(content)).toBeUndefined();
});
