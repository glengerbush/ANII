// Disposable production server. A peer changes the plan while an editor is open.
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
    page.setDefaultTimeout(8000);
    const post = async (path, form) => assert((await page.request.post(origin + path, { form })).ok());
    const name = 'Trip ' + Date.now();
    await post('/projects?/create', { name });
    await page.goto(origin + '/projects', { waitUntil: 'networkidle' });
    const path = await page.getByRole('link', { name }).getAttribute('href');
    await page.getByLabel('Rename ' + name).click();
    const input = page.locator('.project-name-editor[open] input[name=name]');
    await input.fill('Family ' + name);
    await post(path + '?/complete', { completed: 'true' });
    await page.locator('#project-name').fill('Next ' + name);
    await page.locator('#project-name').press('Enter');
    await page.getByRole('link', { name: 'Next ' + name }).waitFor();
    assert.equal(await input.count(), 1);
    assert(await input.isVisible());
    assert.equal(await input.inputValue(), 'Family ' + name);
    await page.getByRole('button', { name: 'Save name' }).click();
    await page.getByRole('link', { name: 'Family ' + name }).waitFor();

    await post('/settings?/createProfile', { name });
    await post('/chores?/create', {
      title: 'Dishes',
      assigneeIds: '[]',
      rule: JSON.stringify({
        frequency: 'daily', interval: 1, startDate: '2026-01-01', months: [], monthDays: [], weekdays: [],
      }),
    });
    await page.goto(origin + '/chores', { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'New chore' }).click();
    const editor = page.locator('.chore-editor');
    await editor.locator('input[name=title]').fill('Garden ' + name);
    await editor.getByRole('checkbox', { name }).check();
    const [profileId] = JSON.parse(await editor.locator('input[name=assigneeIds]').inputValue());
    await post('/settings?/deleteProfile', { profileId: String(profileId), confirmation: name });
    await page.getByRole('button', { name: 'Pause', exact: true }).first().click();
    await page.getByRole('button', { name: 'Resume', exact: true }).first().waitFor();
    const submit = editor.getByRole('button', { name: 'Create chore' });
    assert(await submit.isDisabled());
    await editor.getByRole('button', { name: 'Remove unavailable profiles' }).click();
    await submit.click();
    await page.locator('.schedule').filter({hasText:'Garden ' + name}).waitFor();
    console.log('PASS: opened rename survives archive and Chore assignment can be repaired after Profile removal.');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
