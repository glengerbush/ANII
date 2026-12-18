// A local profile handoff must not wait for an unrelated network sync.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const origin = process.env.TEST_ORIGIN ?? 'http://127.0.0.1:5197';
(async () => {
  const browser = await chromium.launch();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  try {
    const ctx = await browser.newContext();
    const label = 'Peer ' + Date.now();
    assert((await ctx.request.post(origin + '/settings?/createProfile', { headers: { origin }, form: { name: label } })).ok());
    const page = await ctx.newPage();
    const peer = await ctx.newPage();
    for (const tab of [page, peer]) {
      await tab.goto(origin + '/backlog');
      await tab.getByRole('button', {name: 'Sync status · Synced', exact: true}).waitFor();
    }
    await page.bringToFront();
    const picker = '.rail select[name=profileId]';
    assert.notEqual(await page.locator(picker).evaluate(el => el.selectedOptions[0].text), label);
    // Pause a pull while the second tab commits its selection to IndexedDB.
    await page.route('**/api/sync', async route => {
      await gate;
      await route.continue().catch(() => {});
    });
    const request = page.waitForRequest('**/api/sync', {timeout: 5000});
    await page.evaluate(() => window.dispatchEvent(new Event('anii-sync')));
    await request;
    await peer.bringToFront();
    const [id] = await peer.locator(picker).selectOption({ label });
    await page.bringToFront();
    await page.waitForFunction(([selector, id]) => document.querySelector(selector).value === id, [picker, id], {timeout: 4000});
    console.log('PASS: peer selection visible while network sync is stalled.');
  } finally {
    release();
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
