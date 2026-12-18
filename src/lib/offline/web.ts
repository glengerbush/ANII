import { planId } from '../domain/plan-identity';
import { publish } from './engine';
import { exchange } from './exchange';
import { randomId, read, transaction } from './store';
import { localRevision } from './revision';
import type { Replica, Row } from './plan';

async function send(body: Row) {
  const response = await fetch('/api/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-ANII-Client': 'sync-v1' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const data = await response.json();
  if (!response.ok && response.status !== 409) throw Error('Server unavailable. Sync will retry.');
  return data;
}
function sameDevice(current?:Replica, expected?:Replica){
  return current?.deviceId===expected?.deviceId &&
    current?.identity.serverId===expected?.identity.serverId &&
    current?.identity.generation===expected?.identity.generation;
}

async function syncOnce(profileId: number, committed?:()=>void) {
  const state = await read();
  if (state?.quarantine) return false;
  const sync = exchange(state);
  let step = sync.next();
  while (!step.done) step = sync.next(await send(step.value));
  const packet = step.value;
  if (!packet) {
    await transaction((current) => {
      if (current && sameDevice(current,state) && current.pending.length) current.quarantine = true;
      return { state: current, result: null };
    });
    committed?.();
    return true;
  }
  const next = await transaction((current) => {
    if (!sameDevice(current,state) || current?.quarantine) throw Error('Plan changed. Retry sync.');
    const updated = publish(current, {
      ...packet,
      deviceId: state?.deviceId ?? randomId(),
      profileId,
    });
    return { state: updated, result: updated };
  });
  const changed = !state || localRevision(state)!==localRevision(next);
  if(changed) committed?.();
  if (!next.profileDirty || next.quarantine) return changed;

  // A cookie failure must never swallow an already committed replica refresh.
  // Keep profileDirty until the cookie is confirmed for this exact device.
  try {
    const response = await fetch('/profile', {
      method: 'POST',
      body: new URLSearchParams({
        profileId: String(next.profileId),
        planId: planId(next.identity),
        returnTo: '/now',
      }),
      redirect: 'manual',
      signal: AbortSignal.timeout(10000),
    });
    if (response.type === 'opaqueredirect' || response.ok) {
      const profileChanged = await transaction((s) => {
        if (!s || s.quarantine || !sameDevice(s, next)) return { state: s, result: false };
        // Without Web Locks, this response may have overwritten the cookie
        // that a second tab just confirmed for a newer Profile selection.
        const dirty = s.profileId !== next.profileId;
        const changed = !!s.profileDirty !== dirty;
        s.profileDirty = dirty;
        return { state: s, result: changed };
      });
      if (profileChanged) committed?.();
      return profileChanged || changed;
    }
  } catch { /* The next sync retries the profile separately. */ }
  return changed;
}
export async function synchronize(profileId: number, committed?:()=>void) {
  // Browsers without Web Locks still share IndexedDB transactions and server receipts.
  if (!navigator.locks) return syncOnce(profileId,committed);
  return navigator.locks.request('anii-sync', () => syncOnce(profileId,committed));
}
