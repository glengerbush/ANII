// Run against a disposable server. A second client updates capacity during an edit.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const origin = process.env.TEST_ORIGIN ?? 'http://127.0.0.1:5197';
(async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    await page.goto(origin + '/settings', { waitUntil: 'networkidle' });
    const capacity = page.locator('input[name=dailyCapacity]');
    const priorities = page.locator('textarea[name=currentPriorities]');
    const minutes = (await capacity.inputValue()) === '235' ? '245' : '235';
    await priorities.fill('Paint the kitchen');
    const peer = await page.request.post(origin + '/settings?/save', {
      headers: { origin }, form: { dailyCapacity: minutes }
    });
    assert(peer.ok());
    await page.getByRole('button', { name: 'Save changes' }).click();
    await page.getByText('Preferences saved.', { exact: true }).first().waitFor();
    await page.reload({ waitUntil: 'networkidle' });
    assert.equal(await priorities.inputValue(), 'Paint the kitchen');
    assert.equal(await capacity.inputValue(), minutes);
    console.log('PASS: editing priorities preserves a concurrent capacity change.');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
