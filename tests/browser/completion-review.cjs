// Disposable server. Keep the checkbox open while another writer completes again.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const origin = process.env.TEST_ORIGIN ?? 'http://127.0.0.1:5197';
(async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ serviceWorkers: 'block', extraHTTPHeaders: { origin } });
    page.setDefaultTimeout(10000);
    const title = 'Changed completion ' + Date.now();
    const post = async (action, form) => {
      const response = await page.request.post(origin + '/backlog?/' + action, { form });
      assert(response.ok());
    };
    await post('create', { title });
    await page.goto(origin + '/backlog', {waitUntil:'networkidle'});
    const id = await page.locator('.completion-form input[name=id]').first().inputValue();
    await post('state', { id, state:'completed' });
    await page.goto(origin + '/completed', {waitUntil:'networkidle'});
    const reopen = page.getByRole('checkbox', { name:'Mark ' + title + ' incomplete', exact:true });
    await reopen.waitFor();
    await post('state', { id, state:'open' });
    await post('state', { id, state:'completed' });
    await reopen.click();
    await page.getByRole('alert').filter({hasText:'completion changed'}).waitFor();
    await page.reload({waitUntil:'networkidle'});
    assert(await reopen.isChecked());
    await reopen.click();
    await reopen.waitFor({state:'hidden'});
    console.log('PASS: stale Reopen preserves newer Completion until reviewed.');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode=1; });
