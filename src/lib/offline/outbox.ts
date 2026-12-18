import { MAX_SYNC_BYTES, MAX_SYNC_COMMANDS } from '../domain/sync-limits';
import type { Command, Pending, Replica } from './plan';

export const oversized = 'change_too_large';

// QuickJS has no TextEncoder. JSON.stringify escapes lone surrogates, so
// counting Unicode code points here matches the bytes sent by both clients.
function jsonBytes(value: object) {
  let bytes = 0;
  for (const character of JSON.stringify(value)) {
    const code = character.codePointAt(0)!;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

function envelope({ identity, deviceId }: Replica) {
  return { type: 'push', version: 1, identity, deviceId, commands: [] as Command[] };
}

// A saved edit and a conflict resolution can both grow beyond a single
// request. Keep the complete command available for editing and export.
export function flagOversize(state: Replica, pending: Pending) {
  if (pending.problem || jsonBytes(pending.command) <= MAX_SYNC_BYTES - jsonBytes(envelope(state))) return;
  pending.problem = oversized;
  const a = pending.command.action;
  if (a.kind === 'editTask') {
    const record = state.records[a.publicId];
    pending.current = record?.value ? { ...record.value, rev: record.revision } : undefined;
  }
}

// The outbox is in causal order. A single pass propagates each unresolved
// decision through all descendants, including those outside this upload.
export function blockedChanges(state: Replica, tooLarge?: (command: Command) => boolean) {
  const blocked = new Set<string>();
  for (const { command, problem } of state.pending) {
    if (problem || command.dependsOn.some((id) => blocked.has(id)) || tooLarge?.(command))
      blocked.add(command.operationId);
  }
  return blocked;
}

export function outgoing(state: Replica) {
  if (state.quarantine || !state.pending.length) return null;
  const batch = envelope(state);
  const overhead = jsonBytes(batch);
  // Older replicas can have an oversized command without a review flag.
  const sizes = new Map<Command, number>();
  const blocked = blockedChanges(state, (command) => {
    const size = jsonBytes(command);
    sizes.set(command, size);
    return overhead + size > MAX_SYNC_BYTES;
  });
  let bytes = overhead;
  for (const { command } of state.pending) {
    if (blocked.has(command.operationId)) continue;
    const size = sizes.get(command)!;
    const next = bytes + size + Number(batch.commands.length > 0);
    if (next > MAX_SYNC_BYTES) break;
    batch.commands.push(command);
    bytes = next;
    if (batch.commands.length === MAX_SYNC_COMMANDS) break;
  }
  return batch.commands.length ? batch : null;
}
