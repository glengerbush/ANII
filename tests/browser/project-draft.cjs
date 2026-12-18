// First visit to a Project while the initial download is in flight.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const origin = process.env.TEST_ORIGIN ?? 'http://127.0.0.1:5197';
(async () => {
  const browser = await chromium.launch();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  try {
    const ctx = await browser.newContext();
    const name = 'Garden ' + Date.now();
    assert((await ctx.request.post(origin + '/projects?/create', { headers: { origin }, form: { name } })).ok());
    const {data} = await (await ctx.request.get(origin + '/api/mobile/projects')).json();
    const id = data.projects.find(project => project.name === name).id;
    const page = await ctx.newPage();
    page.setDefaultTimeout(15000);
    await page.route('**/api/sync', async route => {
      await gate;
      await route.continue().catch(() => {});
    });
    const downloading = page.waitForRequest('**/api/sync');
    await page.goto(origin + '/projects/' + id);
    await downloading;
    const field = page.locator('#project-task-title');
    await field.fill('Plant garlic');
    release();
    await page.getByRole('button', {name: 'Sync status · Synced', exact: true}).waitFor();
    assert.equal(await field.inputValue(), 'Plant garlic');
    await ctx.setOffline(true);
    await page.reload();
    assert.equal(await field.inputValue(), 'Plant garlic');
    // The write can succeed even when session storage cleanup fails.
    await page.evaluate(() => {
      const remove = Storage.prototype.removeItem;
      Storage.prototype.removeItem = function(key) {
        if (key.startsWith('anii:add:') && /:[a-f0-9]{32}$/.test(key)) throw Error('Storage unavailable');
        remove.call(this, key);
      };
    });
    await field.press('Enter');
    await page.getByRole('button', {name:'Edit Plant garlic', exact:true}).waitFor();
    await page.reload();
    assert.equal(await field.inputValue(), '');
    const planId = await page.locator('.quick-add input[name=planId]').inputValue();
    const legacy = 'anii:add:' + planId + ':project-task-title:' + id;
    const seed = () => page.evaluate(key => {
      sessionStorage.setItem(key, JSON.stringify({title: 'Water seedlings', author: 1}));
    }, legacy);
    await seed();
    await page.reload();
    assert.equal(await field.inputValue(), 'Water seedlings');
    assert.equal(await page.evaluate(key => sessionStorage.getItem(key), legacy), null);
    await field.fill('Water roses');
    await seed();
    await page.reload();
    assert.equal(await field.inputValue(), 'Water roses');
    await field.fill('');
    await page.reload();
    assert.equal(await field.inputValue(), '');

    // Exercise the worker's decoder before it flattens a repeated form field.
    const ambiguous = await page.evaluate(async id => {
      const body = new FormData();
      body.append('id', String(id + 1));
      body.append('id', String(id));
      const result = await fetch('/projects?/delete', {
        method: 'POST', body, headers: { 'x-sveltekit-action': 'true' }
      });
      return { status: result.status, text: await result.text() };
    }, id);
    assert.equal(ambiguous.status, 400);
    assert.match(ambiguous.text, /one value per field/);
    await page.locator('.project-name-editor summary').click();
    await page.getByRole('button', { name: 'Delete ' + name, exact: true }).click();
    const dialog = page.getByRole('dialog');
    assert.equal(await dialog.locator('input[name=baseName]').inputValue(), name);
    await ctx.setOffline(false);
    assert((await ctx.request.post(origin + '/projects?/rename', {
      headers: { origin }, form: { id: String(id), name: 'Renamed garden' }
    })).ok());
    await page.evaluate(() => window.dispatchEvent(new Event('anii-sync')));
    await page.getByRole('heading', { name: 'Delete Renamed garden?', exact: true }).waitFor();
    assert.equal(await dialog.locator('input[name=baseName]').inputValue(), name);
    await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
    await page.getByText(/Project was renamed/).waitFor();
    console.log('PASS: Project drafts, cleanup, repeated fields and rename during deletion.');
  } finally {
    release();
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
