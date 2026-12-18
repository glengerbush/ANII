import { expect, test, vi } from 'vitest';
import * as agent from '../../src/lib/server/capture-agent';
import { runCapture } from '../../src/lib/server/capture-run';
import { createDatabase, database } from '../../src/lib/server/db';
import {
  createProject,
  currentPlanId,
  exportData,
  getBacklog,
  getProject,
  importData,
  recordMessage,
  recordProposal,
} from '../../src/lib/server/repository';
import { actions as projects } from '../../src/routes/projects/+page.server';
import { actions as project } from '../../src/routes/projects/[id]/+page.server';
import { actions as chat } from '../../src/routes/chat/+page.server';
import { GET as history } from '../../src/routes/chat/messages/+server';
import { POST as mobile } from '../../src/routes/api/mobile/[view]/+server';

test('stale Project and Chat actions cannot reuse numeric IDs after a restore', async () => {
  const seed = (db: typeof database.sqlite, title: string) => {
    const id = createProject(title, db);
    const message = recordMessage(title, db);
    const proposal = recordProposal(message, { title, details: '' }, {}, db);
    return { id, message, proposal, running: recordMessage(title + ' running', db) };
  };
  const { id, message, proposal, running } = seed(database.sqlite, 'Original');
  const model = vi.spyOn(agent, 'captureAgent').mockResolvedValueOnce({ plan: {}, model: 'test' } as any);
  const inFlight = runCapture(running);
  const old = currentPlanId();
  const replacement = createDatabase(':memory:').sqlite;
  try {
    expect(seed(replacement, 'Replacement')).toEqual({ id, message, proposal, running });
    importData(exportData(replacement));
  } finally {
    replacement.close();
    model.mockRestore();
  }
  await expect(inFlight).rejects.toThrow(/plan changed/i);
  expect(currentPlanId()).not.toBe(old);
  const cookies = { get: () => '1' };
  const url = new URL('http://localhost/chat/messages');
  expect(await (await history({ url } as any)).json()).toMatchObject({ planId: currentPlanId() });
  const submit = (action: any, target = id, planId = old) =>
    action({
      params: { id: String(id) },
      cookies,
      request: new Request('http://localhost/', {
        method: 'POST',
        body: new URLSearchParams({
          planId,
          id: String(target),
          name: 'New',
          profileId: '1',
          completed: 'true',
          reviewVersion: '3',
        }),
      }),
    });
  for (const action of [
    project.complete,
    project.rename,
    projects.rename,
    projects.create,
    project.delete,
    projects.delete,
  ])
    await expect(submit(action)).resolves.toMatchObject({
      status: 400,
      data: { error: expect.stringMatching(/plan changed/i) },
    });
  for (const action of [chat.accept, chat.reject, chat.edit])
    await expect(submit(action, proposal)).resolves.toMatchObject({ status: 400 });
  for (const action of [chat.retry, chat.delete])
    await expect(submit(action, message)).resolves.toMatchObject({ status: 400 });
  const request = new Request('http://localhost/api/mobile/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-anii-client': 'android-v1' },
    body: JSON.stringify({ action: 'accept', fields: { id: String(proposal), planId: old } }),
  });
  await expect(
    mobile({ request, url: new URL(request.url), params: { view: 'chat' }, cookies } as any),
  ).resolves.toMatchObject({ status: 409 });
  expect(getProject(id)).toMatchObject({ name: 'Replacement', state: 'active' });
  expect(getBacklog({})).toEqual([]);
  await expect(submit(project.complete, id, currentPlanId())).resolves.toMatchObject({ success: true });
  await expect(submit(chat.accept, proposal, currentPlanId())).rejects.toMatchObject({ status: 303 });
  expect(getBacklog({})).toMatchObject([{ title: 'Replacement' }]);
});
