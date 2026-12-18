// Disposable server. Hold autosave while another writer changes the Task.
const { chromium, webkit } = require('playwright');
const assert = require('node:assert/strict');
const origin = process.env.TEST_ORIGIN ?? 'http://127.0.0.1:5197';
(async () => {
  const apple = process.env.BROWSER === 'webkit';
  const browser = await (apple ? webkit : chromium).launch(
    apple && process.env.WEBKIT_PATH ? { executablePath: process.env.WEBKIT_PATH } : {},
  );
  try {
    const page = await browser.newPage({ serviceWorkers: 'block', extraHTTPHeaders: { origin } });
    page.setDefaultTimeout(10000);
    const title = 'Guard ' + Date.now();
    const post = async (action, form) => {
      const response = await page.request.post(origin + '/backlog?/' + action, { form });
      assert(response.ok());
    };
    await page.request.post(origin + '/projects?/create', { form: { name: title } });
    await page.goto(origin + '/projects', { waitUntil: 'networkidle' });
    const path = await page.getByRole('link', { name: title, exact: true }).getAttribute('href');
    await page.request.post(origin + path + '?/create', { form: { title } });
    await page.goto(origin + path, { waitUntil: 'networkidle' });
    const card = page.locator('article.task-card').filter({ hasText: title });
    const id = await card.locator('.completion-form input[name=id]').inputValue();
    const edit = page.getByRole('button', { name: 'Edit ' + title, exact: true });
    const notes = page.getByLabel('Notes', { exact: true });
    async function holdEdit() {
      let resume;
      const hold = new Promise((resolve) => {
        resume = resolve;
      });
      await page.route(
        (url) => url.searchParams.has('/edit'),
        async (route) => {
          const response = await route.fetch();
          await hold;
          await route.fulfill({ response });
        },
        { times: 1 },
      );
      const sent = page.waitForRequest((r) => r.url().includes('?/edit'));
      return { sent, resume };
    }
    await edit.click();
    const queue = await holdEdit();
    await notes.fill('Parking');
    await page.getByRole('button', { name: 'Queue up ' + title, exact: true }).click();
    await queue.sent;
    await post('plan', { taskId: id, profileId: '1', planned: 'true' });
    const planned = page.waitForResponse((r) => r.url().includes('?/plan'));
    queue.resume();
    await planned;
    await page.reload({ waitUntil: 'networkidle' });
    assert.equal(await page.getByRole('button', { name: 'Unqueue ' + title, exact: true }).count(), 1);

    // The global navigation guard must not replay an editable form with
    // whatever a person typed after pressing Enter.
    for (const rename of [false, true]) {
      await edit.click();
      const paused = await holdEdit();
      await notes.fill(rename ? 'Hotel' : 'Airport');
      if (rename) await page.getByLabel('Rename ' + title).click();
      const input = page.locator(rename ? 'input[name=name]' : '#project-task-title');
      await input.fill('First submission');
      await input.press('Enter');
      await paused.sent;
      const posted = page.waitForResponse((r) => r.url().includes(rename ? '?/rename' : '?/create'));
      if (await input.isEditable()) await input.fill('Still typing');
      paused.resume();
      const response = await posted;
      const fields = new URLSearchParams(response.request().postData());
      assert.equal(fields.get(rename ? 'name' : 'title'), 'First submission');
      assert.equal((await response.json()).type, 'success');
      await page.reload({ waitUntil: 'networkidle' });
    }

    await edit.click();
    const complete = await holdEdit();
    await notes.fill('Flights');
    await page.getByRole('button', { name: 'Mark complete', exact: true }).click();
    await complete.sent;
    await page.request.post(origin + path + '?/complete', { form: { completed: 'true' } });
    const completion = page.waitForResponse((r) => r.url().includes('?/complete'));
    complete.resume();
    const result = await completion;
    const fields = new URLSearchParams(result.request().postData());
    assert.equal(fields.get('completed'), 'true');
    assert.equal(fields.get('stateVersion'), '0');
    assert.equal((await result.json()).type, 'failure');
    await page.reload({ waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Reopen project' }).click();
    await page.getByRole('button', { name: 'Mark complete', exact: true }).waitFor();

    await page.getByLabel('Rename First submission').click();
    await page.getByRole('button', { name: 'Delete First submission' }).click();
    const confirm = page.getByRole('dialog');
    assert.equal(await confirm.locator('input[name=stateVersion]').inputValue(), '2');
    await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.reload({ waitUntil: 'networkidle' });

    await edit.click();
    await page.locator('input[name=startDate]').fill('2031-02-01');
    await page.getByRole('button', { name: 'Delete ' + title }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    assert.equal(await dialog.isVisible(), false);
    await page.getByRole('button', { name: 'Discard schedule changes' }).click();

    const today = await card.locator('.completion-form input[name=planDate]').inputValue();
    const rule = {
      startDate: today,
      frequency: 'daily',
      interval: 1,
      weekdays: [],
      months: [],
      monthDays: [],
    };
    const choreTitle = 'Dishes ' + Date.now();
    const create = await page.request.post(origin + '/chores?/create', {
      form: { title: choreTitle, rule: JSON.stringify(rule), assigneeIds: '[]' },
    });
    assert(create.ok());
    await page.goto(origin + '/now', { waitUntil: 'networkidle' });
    await edit.click();
    const row = page.locator('[data-chore-row]').filter({ hasText: choreTitle });
    const occurrenceId = await row.locator('.completion-form input[name=occurrenceId]').inputValue();
    const version = Number(await row.locator('.completion-form input[name=revision]').inputValue());
    const chore = await holdEdit();
    await notes.fill('Event');
    await row.getByRole('checkbox').click();
    await chore.sent;
    for (const completed of [true, false]) {
      const peer = await page.request.post(origin + '/chores?/choreComplete', {
        form: { occurrenceId, revision: String(version + (completed ? 0 : 1)), completed: String(completed) },
      });
      assert(peer.ok());
    }
    const checked = page.waitForResponse((r) => r.url().includes('?/choreComplete'));
    chore.resume();
    assert.equal((await (await checked).json()).type, 'failure');
    await row.getByRole('alert').waitFor();

    await post('state', { id, state: 'completed' });
    await page.goto(origin + '/completed', { waitUntil: 'networkidle' });
    await edit.click();
    const reopen = await holdEdit();
    await notes.fill('Tickets');
    await page.getByRole('checkbox', { name: 'Mark ' + title + ' incomplete', exact: true }).click();
    await reopen.sent;
    await post('state', { id, state: 'open' });
    await post('state', { id, state: 'completed' });
    const received = page.waitForResponse((r) => r.url().includes('?/state'));
    reopen.resume();
    assert.equal((await (await received).json()).type, 'failure');
    await page.getByRole('alert').filter({ hasText: 'completion changed' }).waitFor();
    console.log(
      'PASS: Project forms, Quick Add, Queue up, Chore completion and Reopen retain their original intent through autosave, and Cancel closes the dialog.',
    );
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
