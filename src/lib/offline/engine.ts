import { beginExchange, advanceExchange } from './exchange';
import { review, resolvePending, save } from './commands';
import { discardQuarantine, resetVersion } from './revision';
import { reviewCount } from './pending-review';
import { snapshot } from './views';
import { reviewReader, required, type Replica, type Row, type RecordData } from './plan';
import { flagOversize, outgoing } from './outbox';
export { outgoing };

export function publish(s: Replica | undefined, packet: Row): Replica {
  const { page, records, sent, results, profileId, deviceId } = packet;
  if (!page?.capabilities?.includes('change') || !Number.isSafeInteger(page.cursor) || page.next)
    throw Error('Incomplete sync. Update ANII on the server.');
  const identity = { serverId: page.serverId, generation: page.generation };
  if (
    s &&
    ((packet.full && page.cursor < s.cursor) ||
      s.identity.serverId !== identity.serverId ||
      s.identity.generation !== identity.generation)
  ) {
    if (s.pending.length) {
      s.quarantine = true;
      return s;
    }
    s = undefined;
  }
  const state: Replica = s ?? {
    identity,
    profileId,
    deviceId,
    sequence: 0,
    records: {},
    pending: [],
    preferences: {},
    synced: 0,
    cursor: 0,
    timeZone: page.timeZone,
  };
  if (page.cursor < state.cursor) throw Error('This server returned an older copy. Sync again.');
  // Validate the entire upload before applying even the first receipt. An
  // anonymous "applied" must never remove a local edit from the outbox.
  const receipts = new Map<string, Row>();
  // A changed server was handled above. On the same plan, a missing
  // receipt must fail the exchange even if a full download succeeded.
  if (sent) {
    if (!Array.isArray(results) || results.length !== sent.commands.length)
      throw Error('Unconfirmed sync response.');
    for (const [i, command] of sent.commands.entries()) {
      const result = results[i];
      if (
        !result ||
        result.operationId !== command.operationId ||
        !['applied', 'conflict', 'rejected', 'blocked'].includes(result.status)
      )
        throw Error('Unconfirmed sync response.');
      receipts.set(command.operationId, result);
    }
  }
  if (packet.full) state.records = {};
  for (const r of records as RecordData[]) {
    if (!/^[a-f0-9]{32}$/.test(r.publicId) || !r.kind || !r.revision) throw Error('Invalid sync record.');
    if (r.value) state.records[r.publicId] = r;
    else delete state.records[r.publicId];
  }
  const profiles = Object.values(state.records).filter((r) => r.kind === 'profiles');
  if (!profiles.length) throw Error('Incomplete plan.');
  if (!profiles.some((r) => r.value?.id === state.profileId)) {
    state.profileId = profiles[0].value!.id;
    state.profileDirty = true;
  }
  const unproven = new Set<string>();
  state.pending = state.pending.filter((p) => {
    const result = receipts.get(p.command.operationId);
    if (!result) return true;
    if (result.status === 'applied') {
      if (!result.effect?.caused) unproven.add(p.command.operationId);
      return false;
    }
    if (result.status !== 'blocked') {
      p.problem = result.reason ?? 'Needs review';
      p.current = result.current?.value
        ? { ...result.current.value, rev: result.current.revision }
        : result.current;
    }
    return true;
  });
  // Receipts contain the comparison at the time of the original attempt.
  // Later pulls may contain a newer edit, or a deletion.
  const readReview = reviewReader(state);
  for (const [index, pending] of state.pending.entries()) {
    // A dependent undo may be in the next upload. Do not project it over
    // a peer's confirmed completion while waiting for that upload.
    if (unproven.has(pending.command.action.effectOf))
      pending.problem ??= 'Review the earlier change before reversing it.';
    flagOversize(state, pending);
    if (!pending.problem) continue;
    const { action, day } = pending.command;
    // Clock skew can reject any write, including a Quick add or rename.
    // Leave the rejected command intact until an explicit retry gets a new ID.
    const reviewToday = day > page.day ||
      ['nowMove', 'backlogMove', 'projectMove', 'active', 'editChore'].includes(action.op);
    const reviewDay = reviewToday ? (page.day ?? day) : day;
    if (reviewDay !== day) pending.reviewDay = reviewDay;
    else delete pending.reviewDay;
    if (
      action.kind === 'editTask' ||
      action.kind === 'renameProject' ||
      (action.kind === 'createTask' && action.project)
    ) {
      const current = state.records[action.kind === 'createTask' ? action.project : action.publicId];
      pending.current = current ? { ...current.value, rev: current.revision } : undefined;
    } else if (action.kind === 'change') {
      try {
        pending.current = readReview(index, reviewDay);
      } catch {
        pending.current = undefined;
      }
    }
  }
  state.cursor = page.cursor;
  state.synced = Date.now();
  state.timeZone = page.timeZone;
  if (page.preferences) state.preferences = { ...page.preferences, aiOnline: !!page.aiOnline };
  return state;
}

// Android evaluates the same bundled, deterministic projection as the PWA.
// Only JSON crosses the boundary. Storage, networking, clocks and entropy are native.
export function run(s: Replica, input: Row) {
  // QuickJS has no Intl. Native calendar conversions are transient, never
  // part of a persisted replica, export, or upload.
  if (s && input.registrationDays)
    Object.defineProperty(s, 'registrationDays', { value: input.registrationDays, configurable: true });
  switch (input.type) {
    case 'exchange':
      return input.step ? advanceExchange(input.step, input.reply) : beginExchange(input.base, input.upload);
    case 'view':
      return snapshot(s, input.day, input.view, input.query, input.profileId);
    case 'outgoing':
      return outgoing(s);
    case 'publish':
      return publish(s, input);
    case 'reviewCount':
      return reviewCount(s);
    case 'reviewReset':
      return { items: review(s), version: s.quarantine ? resetVersion(s) : null };
    case 'checkReset':
      discardQuarantine(s, input.version);
      return true;
    case 'review':
      return review(s);
    case 'save':
      return { result: save(s, input as Parameters<typeof save>[1]), state: s };
    case 'resolve':
      resolvePending(s, input.id, input.choice, input.newId, input.text, input.version, () =>
        required<string>(input.retryIds?.shift(), 'Missing recovery ID.'),
      );
      return s;
    default:
      throw Error('Unknown planner operation');
  }
}
