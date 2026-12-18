import type { Replica, Row } from './plan';
import { outgoing } from './outbox';

type Identity = Replica['identity'];
type Page = { through: number; after: number };
type Step =
  | { kind: 'verify'; request: { type: 'verify'; version: 1; identity: Identity; since: number } }
  | { kind: 'push'; identity: Identity; cursor: number }
  | { kind: 'pull'; restarts: number; request: {
      type: 'pull'; version: 1; since: number | null; identity?: Identity; page?: Page;
    } }
  | { kind: 'publish'; full: boolean }
  | { kind: 'quarantine' };

function download(since: number | null, identity?: Identity, restarts = 0, page?: Page): Step {
  return { kind: 'pull', restarts, request: { type: 'pull', version: 1, since, identity, page } };
}

// Only metadata crosses the Android bridge between pages. The host retains
// the original upload bytes, receipts and staged records until publication.
export function beginExchange(state: Pick<Replica, 'identity' | 'cursor'> | undefined, upload: boolean): Step {
  if (!state) return download(null);
  const { identity, cursor } = state;
  return upload
    ? { kind: 'verify', request: { type: 'verify', version: 1, identity, since: cursor } }
    : download(cursor, identity);
}

export function advanceExchange(step: Step, reply: Row): Step {
  switch (step.kind) {
    case 'verify':
      if (reply.error === 'bootstrap_required') return { kind: 'quarantine' };
      if (reply.verified !== true) throw Error('Could not verify the server.');
      return { kind: 'push', cursor: step.request.since, identity: step.request.identity };
    case 'push':
      return reply.error ? download(null) : download(step.cursor, step.identity);
    case 'pull': {
      const { since, identity, page } = step.request;
      if (reply.error) {
        if (step.restarts >= 3) throw Error('Plan is changing. Sync will retry.');
        const full = since === null || reply.error === 'bootstrap_required';
        return download(full ? null : since, full ? undefined : identity, step.restarts + 1);
      }
      const { serverId, generation, next, cursor } = reply;
      if (identity && (serverId !== identity.serverId || generation !== identity.generation))
        throw Error('Plan changed. Retry sync.');
      if (next) {
        if (!Number.isSafeInteger(next.after) || !Number.isSafeInteger(next.through) ||
            next.after <= (page?.after ?? since ?? 0) || next.after >= next.through ||
            (page && page.through !== next.through)) throw Error('Invalid sync page.');
        return download(since, { serverId, generation }, step.restarts, next);
      }
      if ((page && cursor !== page.through) || (since !== null && cursor < since))
        throw Error('Invalid sync cursor.');
      return { kind: 'publish', full: since === null };
    }
    default: throw Error('Sync already finished.');
  }
}

// Browser and in-memory devices drive exactly the same requests. No write
// occurs until the host can publish the entire packet in one transaction.
export function* exchange(state?: Replica): Generator<Row, Row | null, Row> {
  const sent = state && outgoing(state);
  let step = beginExchange(state, !!sent);
  const records: Row[] = [];
  let results, page;
  while (step.kind !== 'publish') {
    if (step.kind === 'quarantine') return null;
    const reply = yield step.kind === 'push' ? sent! : step.request;
    if (step.kind === 'push') results = reply.results;
    if (step.kind === 'pull' && !reply.error) {
      page = reply;
      records.push(...reply.records);
    }
    step = advanceExchange(step, reply);
    if (step.kind === 'pull' && !step.request.page) records.length = 0;
  }
  return { page, records, full: step.full, sent, results };
}
