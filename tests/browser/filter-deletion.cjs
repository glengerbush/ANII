// Disposable server. A peer removes the currently selected filters, then a local save refreshes the list.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const origin = process.env.TEST_ORIGIN ?? 'http://127.0.0.1:5197';
(async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ serviceWorkers: 'block', extraHTTPHeaders: { origin } });
    page.setDefaultTimeout(10000);
    const name = 'Deleted ' + Date.now();
    const post = async (action, form) => assert((await page.request.post(origin + action, { form })).ok());
    await post('/settings?/createProfile', { name });
    await post('/projects?/create', { name });
    await page.goto(origin + '/backlog', { waitUntil: 'networkidle' });
    const option = (key) =>
      page
        .locator('#filter-' + key + ' option')
        .filter({ hasText: name })
        .getAttribute('value');
    const project = await option('project');
    const profileId = await option('creator');
    const params = new URLSearchParams({ q: name, project, assignee: profileId, creator: profileId });
    await page.goto(origin + '/backlog?' + params, { waitUntil: 'networkidle' });
    assert.equal(await page.locator('.clear-filter').count(), 4);
    await post('/settings?/deleteProfile', { profileId, confirmation: name });
    await post('/projects?/delete', { id: project });
    await page.locator('#backlog-title').fill(name);
    await page.locator('#backlog-title').press('Enter');
    await page.getByRole('button', { name: 'Edit ' + name, exact: true }).waitFor();
    assert.equal(await page.locator('.clear-filter').count(), 1);
    for (const key of ['project', 'assignee', 'creator'])
      assert.equal(await page.locator('#filter-' + key).inputValue(), '');
    await page.locator('#filter-due').selectOption('1');
    await page.waitForURL('**/*due=1');
    assert.deepEqual(Object.fromEntries(new URL(page.url()).searchParams), { q: name, due: '1' });
    console.log('PASS: deleted Backlog filters clear while other filters persist.');
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
