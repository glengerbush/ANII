import { MAX_SYNC_BYTES, MAX_SYNC_COMMANDS } from '$lib/domain/sync-limits';
import { aiHealthy } from '$lib/server/ai';
import { json, type RequestHandler } from '@sveltejs/kit';
import { z } from 'zod';
import { database } from '$lib/server/db';
import { pull, status, matches } from '$lib/server/sync/read';
import { capabilities, id, push } from '$lib/server/sync/write';

const version = z.literal(1);
const identity = z.strictObject({ serverId: id, generation: id });
const cursor = z.number().int().nonnegative();
const envelope = z.discriminatedUnion('type', [
  z.strictObject({ version, type: z.literal('verify'), identity, since: cursor }),
  z.strictObject({
    version,
    type: z.literal('pull'),
    identity: identity.optional(),
    since: cursor.nullable(),
    page: z.strictObject({ after: cursor, through: cursor }).optional(),
    limit: z.number().int().min(1).max(500).optional(),
  }),
  z.strictObject({
    version,
    type: z.literal('push'),
    identity,
    deviceId: id,
    commands: z.array(z.unknown()).min(1).max(MAX_SYNC_COMMANDS),
  }),
]);
function respond(data: object, status = 200) {
  return json({ version: 1, ...data }, { status, headers: { 'cache-control': 'no-store' } });
}
export const POST: RequestHandler = async ({ request }) => {
  if (
    request.headers.get('x-anii-client') !== 'sync-v1' ||
    request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json'
  )
    return respond({ error: 'use_sync_protocol' }, 415);
  const text = await request.text();
  if (Buffer.byteLength(text) > MAX_SYNC_BYTES) return respond({ error: 'batch_too_large' }, 413);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return respond({ error: 'invalid_json' }, 400);
  }
  const result = envelope.safeParse(body);
  if (!result.success) return respond({ error: 'invalid_envelope' }, 400);
  const input = result.data;
  if (input.type === 'verify') {
    const current = status(database.sqlite);
    if (!matches(current, input.identity) || current.cursor < input.since)
      return respond({ error: 'bootstrap_required' }, 409);
    return respond({ verified: true });
  }
  const output =
    input.type === 'pull'
      ? pull(database.sqlite, input, input.identity)
      : push(database.sqlite, input.identity, input.deviceId, input.commands);
  if ('error' in output) return respond(output, 409);
  if (input.type === 'pull' && 'cursor' in output && output.cursor !== null)
    return respond({ capabilities, ...output, aiOnline: await aiHealthy() });
  return respond({ capabilities, ...output });
};
