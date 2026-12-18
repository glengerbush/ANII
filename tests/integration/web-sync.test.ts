import { device as replica, fresh } from './offline-device';
import { pull } from '$lib/server/sync/read';
import { capabilities, push } from '$lib/server/sync/write';
import { createProfile, getBacklog } from '$lib/server/repository';
import { afterEach, expect, test, vi } from 'vitest';
import { synchronize } from '$lib/offline/web';
import { discardQuarantine, localRevision, resetVersion } from '$lib/offline/revision';
import type { Replica } from '$lib/offline/plan';

const device = vi.hoisted(() => ({ state: undefined as Replica | undefined }));
vi.mock('$lib/offline/store', () => ({
  read: async () => structuredClone(device.state),
  transaction: async (apply: (s?: Replica) => { state?: Replica; result: unknown }) => {
    const { state, result } = apply(structuredClone(device.state));
    device.state = state;
    return result;
  },
  randomId: () => 'a'.repeat(32),
}));
afterEach(() => {
  vi.unstubAllGlobals();
  device.state = undefined;
});

function server() {
  let cursor = 1;
  let cookie = false;
  vi.stubGlobal('navigator', {});
  vi.stubGlobal('fetch', async (url: string, request: RequestInit) => {
    if (url === '/profile') {
      if (!cookie) throw Error('Interrupted');
      return Response.json({});
    }
    const { since } = JSON.parse(String(request.body));
    return Response.json({
      capabilities: ['change'], cursor, next: null,
      serverId: 'b'.repeat(32), generation: 'c'.repeat(32), timeZone: 'UTC',
      records: [
        { publicId: 'd'.repeat(32), kind: 'profiles', value: { id: 1, name: 'A' }, revision: 1 },
        { publicId: 'e'.repeat(32), kind: 'tasks', value: { id: 1, title: 'Peer edit' }, revision: 2 },
      ].filter(record => record.revision > since && record.revision <= cursor),
    });
  });
  return { edit: () => cursor++, repair: () => cookie = true };
}

test('bootstrap signals a refresh even when subsequent pulls are unchanged', async () => {
  server();
  expect(await synchronize(1)).toBe(true);
  expect(await synchronize(1)).toBe(false);
});

test('the pull is visible before cookie repair and the failed repair retries', async () => {
  const peer = server();
  await synchronize(1);
  const original = localRevision(device.state!);
  device.state!.profileDirty = true;
  peer.edit();
  const visible: number[] = [];
  expect(await synchronize(1, () => visible.push(device.state!.cursor))).toBe(true);
  expect(visible).toEqual([2]);
  expect(localRevision(device.state!)).not.toBe(original);
  expect(device.state!.profileDirty).toBe(true);
  peer.repair();
  expect(await synchronize(1)).toBe(true);
  expect(device.state!.profileDirty).toBe(false);
});

test('reset compares the reviewed plan, device and outbox inside the write', async () => {
  server();
  await synchronize(1);
  const s = device.state!;
  s.quarantine = true;
  const expected = resetVersion(s);
  const pending = [{ command: { operationId: 'pending' } }] as Replica['pending'];
  for (const change of [
    { deviceId: 'replacement' }, { quarantine: false }, { sequence: 1 }, { pending },
    { identity: { ...s.identity, generation: 'restored' } },
  ]) {
    expect(() => discardQuarantine({ ...s, ...change }, expected)).toThrow(/nothing was discarded/i);
  }
  s.pending = pending;
  expect(discardQuarantine(s, resetVersion(s))).toEqual({
    state: undefined, result: { identity: s.identity, pending },
  });
});

test('a missing upload receipt fails the exchange and a valid retry confirms the same operation',async()=>{
  const db=fresh(),d=replica(db);
  d.save('now','quickAdd',{title:'Eggs'});
  device.state=d.state;
  const ids:string[]=[];
  vi.stubGlobal('navigator',{});
  vi.stubGlobal('fetch',async (_:string,req:RequestInit)=>{
    const msg=JSON.parse(String(req.body));
    if(msg.type==='verify')return Response.json({verified:true});
    if(msg.type==='pull')return Response.json({...pull(db,{since:msg.since},msg.identity),capabilities});
    ids.push(msg.commands[0].operationId);
    const response=push(db,msg.identity,msg.deviceId,msg.commands);
    return Response.json(ids.length===1?{version:1}:response);
  });
  await expect(synchronize(1)).rejects.toThrow(/unconfirmed/i);
  expect(device.state.pending).toHaveLength(1);
  await synchronize(1);
  expect(ids).toEqual([ids[0],ids[0]]);
  expect(device.state.pending).toHaveLength(0);
  expect(getBacklog({},db)).toMatchObject([{title:'Eggs'}]);
});

test('a delayed cookie response cannot leave another tab’s Profile switch unconfirmed', async () => {
  const db = fresh();
  const other = createProfile('Alex', db);
  const d = replica(db);
  device.state = d.state;
  device.state.profileDirty = true;
  let cookie: number | undefined;
  let resume!: () => void;
  let started!: () => void;
  const delayed = new Promise<void>((resolve) => (resume = resolve));
  const firstRequest = new Promise<void>((resolve) => (started = resolve));
  vi.stubGlobal('navigator', {});
  vi.stubGlobal('fetch', async (url: string, req: RequestInit) => {
    if (url === '/profile') {
      const profile = Number((req.body as URLSearchParams).get('profileId'));
      if (profile === 1) {
        started();
        await delayed;
      }
      cookie = profile;
      return Response.json({});
    }
    const msg = JSON.parse(String(req.body));
    return Response.json({ ...pull(db, { since: msg.since }, msg.identity), capabilities });
  });
  const earlier = synchronize(1);
  await firstRequest;
  // The other tab writes its own snapshot, as IndexedDB does.
  device.state = { ...device.state, profileId: other, profileDirty: true };
  await synchronize(other);
  expect(cookie).toBe(other);
  expect(device.state.profileDirty).toBe(false);
  resume();
  await earlier;
  expect(cookie).toBe(1);
  expect(device.state.profileId).toBe(other);
  expect(device.state.profileDirty).toBe(true);
  await synchronize(other);
  expect(cookie).toBe(other);
  expect(device.state.profileDirty).toBe(false);
});

test('an interrupted second page discards only the staged records and restarts from the committed cursor', async () => {
  server();
  await synchronize(1);
  const {identity, cursor} = device.state!;
  const partial = {publicId: 'a'.repeat(32), revision: 2, kind:'tasks', value:{id:3,title:'Stale'}};
  const replies = [
    {...identity, records:[partial], next:{after:2,through:3}, cursor:null},
    {error:'restart_pull'},
    {...identity, records:[], next:null, cursor:4, capabilities:['change'], timeZone:'UTC'},
  ];
  const requests: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch',async (_url:string, init:RequestInit)=>{
    requests.push(JSON.parse(String(init.body)));
    return Response.json(replies.shift());
  });
  await synchronize(1);
  expect(requests.map(request=>request.since)).toEqual([cursor,cursor,cursor]);
  expect(requests.map(request=>request.page)).toEqual([undefined,{after:2,through:3},undefined]);
  expect(device.state?.records[partial.publicId]).toBeUndefined();
  expect(device.state?.cursor).toBe(4);
});

test('a replaced server quarantines pending work without uploading or pulling',async()=>{
  const d=replica(fresh());
  d.save('now','quickAdd',{title:'Keep here'});
  device.state=d.state;
  vi.stubGlobal('navigator',{});
  const calls:string[]=[];
  vi.stubGlobal('fetch',async (_url:string, init:RequestInit)=>{
    calls.push(JSON.parse(String(init.body)).type);
    return Response.json({error:'bootstrap_required'},{status:409});
  });
  await synchronize(1);
  expect(calls).toEqual(['verify']);
  expect(device.state.quarantine).toBe(true);
  expect(device.state.pending).toHaveLength(1);
});

test('a changing server cannot cause endless page restarts',async()=>{
  vi.stubGlobal('navigator',{});
  const send=vi.fn(async()=>Response.json({error:'restart_pull'},{status:409}));
  vi.stubGlobal('fetch',send);
  await expect(synchronize(1)).rejects.toThrow(/changing/);
  expect(send).toHaveBeenCalledTimes(4);
  expect(device.state).toBeUndefined();
});
