import { afterEach, expect, test, vi } from 'vitest';
import { GET, POST } from '../../src/routes/api/mobile/[view]/+server';
import { createTask, exportData, getNow, importData, today, updateTask } from '$lib/server/repository';

function event(action?: string, fields?: Record<string,string>) {
  const url = new URL('http://localhost/api/mobile/now');
  return {
    params: { view: 'now' }, url, cookies: { get: () => '1' },
    request: new Request(url, action ? {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-anii-client': 'android-v1' },
      body: JSON.stringify({ action, fields }),
    } : {}),
  } as unknown as Parameters<typeof GET>[0];
}
afterEach(() => vi.unstubAllGlobals());

test('mobile plan review checks the observed identity, revision and generation before acting', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(Error('offline')));
  const id = createTask({ title: 'Pay bill', dueAt: today() });
  async function review() {
    const view = await (await GET(event())).json();
    const fields = { planId: view.planId, actorKey: view.activeProfile.key, profileId: '1', planDate: today() };
    const { origin } = await (await POST(event('sanity', fields))).json();
    expect(origin.planRevision).toBe(view.planRevision);
    expect(origin.actorKey).toBe(view.activeProfile.key);
    const task = origin.tasks[id];
    return { ...fields, taskKey: task.taskKey, taskRevision: String(task.taskRevision),
      planRevision: String(origin.planRevision), settingsKey: origin.settingsKey, taskId: String(id), choice: 'Add' };
  }
  const initial = await review();
  for (const key of ['taskKey','taskRevision','planRevision','settingsKey','actorKey','profileId','planDate','planId']) {
    const request = event('concern', { ...initial, [key]: 'stale' });
    expect((await POST(request)).status).toBeGreaterThanOrEqual(400);
  }
  updateTask(id, { title: 'Another bill' });
  expect((await POST(event('concern', initial))).status).toBe(400);
  const beforeRestore = await review();
  importData(exportData());
  expect((await POST(event('concern', beforeRestore))).status).toBe(409);
  expect(getNow(today())).toEqual([]);
  expect((await POST(event('concern', await review()))).status).toBe(200);
  expect(getNow(today()).map(t => t.id)).toEqual([id]);
});
