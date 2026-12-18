// Disposable server. Hold a successful save across navigation and a new edit.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const origin = process.env.TEST_ORIGIN ?? 'http://127.0.0.1:5197';
(async () => {
  const browser = await chromium.launch();
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  try {
    const page = await browser.newPage({ serviceWorkers: 'block', extraHTTPHeaders: { origin } });
    page.setDefaultTimeout(10000);
    await page.addInitScript(() => {
      const { setItem, removeItem } = Storage.prototype;
      Storage.prototype.setItem = function(key, value) {
        if (this === sessionStorage && key.startsWith('anii:schedule-draft:') && window.blockStore)
          throw new DOMException('Full', 'QuotaExceededError');
        return setItem.call(this, key, value);
      };
      Storage.prototype.removeItem = function(key) {
        if (this === sessionStorage && key.startsWith('anii:schedule-draft:') && window.blockCleanup)
          throw Error('Storage unavailable');
        return removeItem.call(this, key);
      };
    });
    const title = 'Schedule receipt ' + Date.now();
    await page.request.post(origin + '/backlog?/create', { form: { title } });
    await page.goto(origin + '/backlog', { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Edit ' + title, exact: true }).click();
    const date = page.locator('input[name=startDate]');
    await date.fill('2030-01-10');
    await page.route(url => url.search === '?/schedule', async route => {
      const response = await route.fetch();
      await hold;
      await route.fulfill({ response });
    });
    const sent = page.waitForRequest(r => r.url().endsWith('?/schedule'));
    await page.locator('.task-details select[name=assigneeId]').selectOption('everyone');
    await sent;
    for (const path of ['projects', 'backlog']) {
      await page.locator('.rail a[href="/' + path + '"]').first().click();
      await page.waitForURL('**/' + path);
    }
    await date.fill('2030-02-15');
    const receipt = page.waitForResponse(r => r.url().endsWith('?/schedule'));
    release();
    assert.equal((await (await receipt).json()).type, 'success');
    await page.waitForLoadState('networkidle');
    await page.reload({ waitUntil: 'networkidle' });
    assert.equal(await date.inputValue(), '2030-02-15');

    // Quota failure leaves the previous revision in storage. A failed
    // discard must keep the latest in-memory date and offer another try.
    await page.evaluate(() => { window.blockStore = window.blockCleanup = true; });
    await date.fill('2030-03-17');
    const discard = page.getByRole('button', { name: 'Discard schedule changes' });
    await discard.click();
    await page.getByRole('alert').filter({ hasText: 'Could not discard' }).waitFor();
    assert.equal(await date.inputValue(), '2030-03-17');
    await page.evaluate(() => { window.blockStore = window.blockCleanup = false; });
    await discard.click();
    assert.equal(await date.inputValue(), '2030-01-10');
    const stored = () => page.evaluate(() => Object.keys(sessionStorage).some(key => key.startsWith('anii:schedule-draft:')));
    assert.equal(await stored(), false);

    // Cleanup after a successful save never posts the same change twice.
    let saves = 0;
    page.on('request', request => { if (request.url().endsWith('?/schedule')) saves++; });
    await date.fill('2030-04-01');
    await page.evaluate(() => { window.blockCleanup = true; });
    const save = page.getByRole('button', { name: 'Save schedule', exact: true });
    await save.click();
    await page.getByRole('alert').filter({ hasText: 'Schedule saved.' }).waitFor();
    await page.locator('button:enabled').filter({ hasText: 'Retry draft cleanup' }).waitFor();
    await page.evaluate(() => { window.blockCleanup = false; });
    await page.getByRole('button', { name: 'Retry draft cleanup' }).click();
    await page.reload({ waitUntil: 'networkidle' });
    assert.equal(await stored(), false);
    await page.getByRole('button', { name: 'Edit ' + title, exact: true }).click();
    assert.equal(await date.inputValue(), '2030-04-01');
    assert.equal(saves, 1);

    // The Schedule can flush its own Task, but in-flight work without a
    // durable draft must still block navigation until a receipt arrives.
    await page.evaluate(() => { window.blockStore = true; });
    await date.fill('2030-05-03');
    let abort;
    const interrupted = new Promise(resolve => { abort = resolve; });
    await page.route(url => url.search === '?/schedule', async route => {
      await interrupted;
      await route.abort();
    }, { times: 1 });
    const saving = page.waitForRequest(r => r.url().endsWith('?/schedule'));
    const assignee = page.locator('.task-details select[name=assigneeId]');
    await assignee.selectOption('1');
    await saving;
    await page.locator('.rail a[href="/projects"]').first().click();
    await page.getByRole('alert').filter({ hasText: 'before leaving' }).waitFor();
    abort();
    await page.getByRole('alert').filter({ hasText: 'Could not confirm' }).waitFor();
    assert.equal(new URL(page.url()).pathname, '/backlog');
    assert.equal(await date.inputValue(), '2030-05-03');
    assert.equal(await assignee.inputValue(), '1');
    await discard.click();

    // A date typed while Close waits for a content save also needs protection.
    let resume;
    const editing = new Promise(resolve => { resume = resolve; });
    await page.route(url => url.search === '?/edit', async route => {
      const response = await route.fetch();
      await editing;
      await route.fulfill({ response });
    }, { times: 1 });
    const editSent = page.waitForRequest(r => r.url().endsWith('?/edit'));
    await page.getByLabel('Notes', { exact: true }).fill('Saving content');
    await page.getByRole('button', { name: 'Close ' + title, exact: true }).click();
    await editSent;
    await date.fill('2030-06-01');
    resume();
    await page.getByRole('alert').filter({ hasText: 'before closing' }).waitFor();
    assert.equal(await date.inputValue(), '2030-06-01');
    await discard.click();
    await page.evaluate(() => { window.blockStore = false; });

    // Both removal controls must persist the submitted intent, including
    // when the failure outlives the editor and Save is used after reload.
    for (const button of [true, false]) {
      await page.route(url => url.search === '?/schedule', route => route.abort(), { times: 1 });
      if (button) await page.getByRole('button', { name: 'Remove schedule', exact: true }).click();
      else await assignee.selectOption('none');
      await page.getByRole('alert').filter({ hasText: 'Could not confirm' }).waitFor();
      await page.reload({ waitUntil: 'networkidle' });
      assert.equal(await assignee.inputValue(), 'none');
      if (button) {
        await date.fill('2030-07-10');
        assert.equal(await assignee.inputValue(), 'everyone');
        await discard.click();
      }
    }
    const retry = page.waitForRequest(r => r.url().endsWith('?/schedule'));
    await save.click();
    assert.match((await retry).postData(), /name="assigneeId"\r\n\r\nnone/);
    await page.waitForFunction(() => document.querySelector('input[name=startDate]')?.value === '');

    // If the recovered revision is unchanged, a late receipt must release
    // its navigation guard and supply the next edit's fresh scheduleVersion.
    let confirm;
    const paused = new Promise(resolve => { confirm = resolve; });
    await page.route(url => url.search === '?/schedule', async route => {
      await paused;
      await route.continue();
    }, { times: 1 });
    await date.fill('2030-09-01');
    const posting = page.waitForRequest(r => r.url().endsWith('?/schedule'));
    await assignee.selectOption('everyone');
    await posting;
    for (const path of ['projects', 'backlog']) {
      await page.locator('.rail a[href="/' + path + '"]').first().click();
      await page.waitForURL('**/' + path);
    }
    await page.getByText('Unsaved changes', { exact: true }).waitFor();
    confirm();
    await page.locator('.task-save').getByText('Saved', { exact: true }).waitFor();
    assert.equal(await date.inputValue(), '2030-09-01');
    await date.fill('2030-10-01');
    const followup = page.waitForResponse(r => r.url().endsWith('?/schedule'));
    await save.click();
    assert.equal((await (await followup).json()).type, 'success');
    await page.locator('.rail a[href="/projects"]').first().click();
    await page.waitForURL('**/projects');
    console.log('PASS: late receipts, quota failure during navigation and close, discard and cleanup-only retries.');
  } finally {
    release();
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
