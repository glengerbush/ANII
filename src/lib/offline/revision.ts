import { planId } from '../domain/plan-identity';
import type { Replica } from './plan';

// Ignore last contact time. A pull can change preferences or acknowledge
// operations without advancing the server cursor.
export function localRevision(s: Replica) {
  return JSON.stringify([planId(s.identity),s.deviceId,s.cursor,s.sequence,s.profileId,
    s.quarantine,s.preferences,s.timeZone,s.pending.map(p=>[p.command.operationId,p.problem])]);
}

export function resetVersion(s: Replica) {
  return JSON.stringify([planId(s.identity),s.deviceId,s.quarantine,s.sequence,s.pending]);
}

export function discardQuarantine(s: Replica|undefined, expected:string) {
  if(!s?.quarantine || resetVersion(s)!==expected)
    throw Error('The local plan changed. Nothing was discarded. Review the current changes.');
  return {state:undefined,result:{identity:s.identity,pending:s.pending}};
}
