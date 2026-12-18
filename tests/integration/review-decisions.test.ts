import { afterEach, expect, test, vi } from 'vitest';
import { actions } from '../../src/routes/now/+page.server';
import { POST as stream } from '../../src/routes/now/check/+server';
import { POST as mobile } from '../../src/routes/api/mobile/[view]/+server';
import { actions as chat } from '../../src/routes/chat/+page.server';
import { chatResponse } from '../fixtures/ai/stream';
import { consumeAiStream } from '$lib/ai-stream';
import { saveAiResult } from '$lib/server/ai-proposals';
import { database } from '$lib/server/db';
import {
  addToPlan, createProject, createTask, getBacklog, getNow, recordMessage, recordProposal, renameProject,
  saveSettings, today, updateTask,
} from '$lib/server/repository';

afterEach(() => vi.unstubAllGlobals());
function event<T = Parameters<typeof stream>[0]>(fields: Record<string, string>) {
  return {
    cookies: { get: () => '1' },
    request: new Request('http://localhost/now', { method: 'POST', body: new URLSearchParams(fields) }),
  } as unknown as T;
}
async function checkPlan() {
  const response = await stream(event({ profileId: '1', planDate: today() }));
  let result;
  await consumeAiStream(response, e => { if (e.type === 'done') result = e.result; });
  return result as unknown as Awaited<ReturnType<typeof import('$lib/server/plan-check').checkNow>>;
}
test('streamed Check plan rejects missing proof and a renamed Task without moving it', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(Error('offline')));
  const id = createTask({ title: 'Due', dueAt: today() });
  const add = (fields: Record<string,string>) => actions.concern(event({
    taskId: String(id), profileId: '1', planDate: today(), choice: 'Add', ...fields,
  }));
  const { origin } = await checkPlan();
  expect(origin?.tasks[id].taskKey).toBeTruthy();
  const { tasks, ...stamp } = origin;
  const proof = Object.fromEntries(Object.entries({ ...stamp, ...tasks[id] }).map(([k,v])=>[k,String(v)]));
  expect(await add({})).toMatchObject({ status: 400 });
  updateTask(id, { title: 'Changed elsewhere' });
  expect(await add(proof)).toMatchObject({ status: 400 });
  expect(getNow().map(t => t.id)).not.toContain(id);
});

test.each([
  ['daily_capacity_minutes', '120'],
  ['deadline_buffer_days', '4'],
  ['current_priorities', 'Clearing the backlog'],
])('Check plan rejects a stale Move after changing %s and permits appearance changes', async (key, value) => {
  const taskId = createTask({ title: 'A full hour', duration: '1h' });
  addToPlan(taskId, today(), 'also');
  saveSettings({ daily_capacity_minutes: '30', deadline_buffer_days: '2', current_priorities: '', theme: 'light' });
  vi.stubGlobal('fetch', vi.fn(async () => chatResponse(JSON.stringify({ concerns: [{
    taskId, basis: 'capacity', observation: 'An hour exceeds 30 minutes', reason: 'Capacity', choices: ['Move'],
  }] }))));
  const review = await checkPlan();
  expect(review.concerns).toMatchObject([{ taskId, choices: ['Move'] }]);
  const { tasks, ...stamp } = review.origin;
  const fields = Object.fromEntries(Object.entries({ ...stamp, ...tasks[taskId], taskId, choice: 'Move' })
    .map(([k,v]) => [k,String(v)]));
  saveSettings({ [key]: value });
  expect(await actions.concern(event(fields))).toMatchObject({status: 400, data: {error: expect.stringMatching(/Check plan again/)}});
  expect(getNow().some(t => t.id === taskId)).toBe(true);
  saveSettings({ daily_capacity_minutes: '30', deadline_buffer_days: '2', current_priorities: '', theme: 'dark' });
  expect(await actions.concern(event(fields))).toMatchObject({concernResult: 'Removed from Now.'});
  expect(getNow().some(t => t.id === taskId)).toBe(false);
});

async function approve(id: unknown, reviewToken='') {
  const url = new URL('http://localhost/api/mobile/chat');
  return mobile({ ...event({}), url, params: {view:'chat'}, request: new Request(url,{
    method: 'POST', headers: {'x-anii-client':'android-v1','content-type':'application/json'},
    body: JSON.stringify({action:'accept',fields:{id:String(id),reviewVersion:'3',reviewToken}}),
  }) } as Parameters<typeof mobile>[0]);
}

test('editing an older standalone suggestion on web requires a fresh mobile approval', async () => {
  const id = recordProposal(recordMessage('Phone call'), { title: 'Call Sam', duration: '15m' });
  await expect(chat.edit(event<Parameters<typeof chat.edit>[0]>({ id: String(id), title: 'Call Mary', details: 'Tomorrow' })))
    .rejects.toMatchObject({status: 303});
  const first = await approve(id);
  expect(first.status).toBe(409);
  const {reviewRequired} = await first.json();
  const updated = JSON.parse(reviewRequired.payload);
  expect(updated).toMatchObject({title: 'Call Mary', details: 'Tomorrow', duration: '15m'});
  expect(updated.reviewToken).toBeTruthy();
  expect(getBacklog().some(t => t.title.startsWith('Call '))).toBe(false);
  expect((await approve(id, updated.reviewToken)).ok).toBe(true);
  expect((await approve(id, updated.reviewToken)).ok).toBe(false);
  expect(getBacklog().filter(t => t.title === 'Call Mary')).toMatchObject([{duration_bucket:'15m'}]);
});

test('mobile approval returns the revised preview, protects stale tabs and applies only once', async () => {
  const project = createProject('Old name');
  const messageId = recordMessage('Add a task');
  saveAiResult(messageId, { tasks: [{ ref: 'one', title: 'Read', projectIds: [project] }] }, 'fixture');
  const id = database.sqlite.prepare('SELECT id FROM ai_proposals WHERE message_id=?').pluck().get(messageId);
  renameProject(project, 'New name');
  const first = await approve(id);
  expect(first.status).toBe(409);
  const {reviewRequired} = await first.json();
  expect(reviewRequired.id).toBe(id);
  const updated = JSON.parse(reviewRequired.payload);
  expect(updated.reviewToken).toBeTruthy();
  expect(JSON.stringify(updated.review)).toContain('New name');
  expect((await (await approve(id)).json()).reviewRequired).toEqual(reviewRequired);
  expect(getBacklog().filter(t=>t.title==='Read')).toHaveLength(0);
  expect((await approve(id,updated.reviewToken)).status).toBe(200);
  expect((await approve(id,updated.reviewToken)).ok).toBe(false);
  expect(getBacklog().filter(t=>t.title==='Read')).toHaveLength(1);
});
