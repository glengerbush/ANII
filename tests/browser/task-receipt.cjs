// Disposable server. Inject a refresh failure after the server accepts Queue up.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const origin = process.env.TEST_ORIGIN ?? 'http://127.0.0.1:5197';
(async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ serviceWorkers: 'block', extraHTTPHeaders: { origin } });
    const title = 'Queue receipt ' + Date.now();
    const prerequisite = 'Prerequisite ' + Date.now();
    await page.request.post(origin + '/backlog?/create', { form: { title } });
    await page.request.post(origin + '/backlog?/create', { form: { title: prerequisite } });
    const other = 'Other ' + Date.now();
    await page.request.post(origin + '/backlog?/create', { form: { title: other } });
    await page.goto(origin + '/backlog', { waitUntil: 'networkidle' });
    let writes = 0;
    await page.route(url => url.searchParams.has('/plan'), async route => {
      writes++;
      const response = await route.fetch();
      assert.equal((await response.json()).type, 'success');
      await page.evaluate(() => {
        Element.prototype.checkVisibility = () => { throw Error('Cannot read viewport'); };
      });
      await route.fulfill({ response });
    });
    await page.getByRole('button', { name: 'Queue up ' + title, exact: true }).click();
    const message = await page.locator('.plan-error').innerText({timeout:5000});
    assert.match(message, /saved.*refresh/i);
    assert.doesNotMatch(message, /try again/i);
    assert.equal(writes, 1);
    await page.reload({ waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Unqueue ' + title, exact: true }).waitFor();
    await page.getByRole('button', { name: 'Edit ' + title, exact:true }).click();
    await page.getByRole('button', { name:'Add dependency' }).click();
    const picker = page.getByRole('combobox', { name:'Prerequisite task' });
    await picker.fill(prerequisite);
    await page.getByRole('option', { name:prerequisite, exact:true }).click();
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Prerequisite task'
      && document.activeElement.getAttribute('aria-expanded') === 'false');
    // Two independent rows. The successful one must not hide a late cycle rejection.
    const toggle = (verb, name) => page.getByRole('button', { name:verb+' '+name, exact:true }).click();
    await toggle('Close',title);
    await toggle('Edit',prerequisite);
    const held = Promise.withResolvers();
    const release = Promise.withResolvers();
    await page.route(url => url.searchParams.has('/dependency'), async route => {
      const response = await route.fetch();
      assert.equal((await response.json()).status,400);
      held.resolve();
      await release.promise;
      await route.fulfill({response});
    }, {times:1});
    await page.getByRole('button',{name:'Add dependency'}).click();
    await picker.fill(title);
    await picker.press('Enter');
    await held.promise;
    await page.getByRole('button',{name:'Add dependency'}).click();
    await picker.last().fill(other);
    await picker.last().press('Enter');
    await page.getByRole('button',{name:'Remove dependency '+other}).waitFor({timeout:5000});
    await toggle('Close',prerequisite);
    release.resolve();
    await page.getByRole('alert').filter({hasText:/cycle/i}).waitFor({timeout:5000});
    await toggle('Close',prerequisite);
    await toggle('Edit',title);
    await page.evaluate(() => {
      Element.prototype.checkVisibility = () => { throw Error('Cannot refresh prerequisites'); };
    });
    await page.getByRole('button', { name:'Remove dependency ' + prerequisite }).click();
    await page.getByRole('alert').filter({hasText:/saved.*refresh/i}).waitFor({timeout:5000});
    assert.equal(await picker.count(), 0);
    await page.goto(origin + '/chores', { waitUntil: 'networkidle' });
    await page.locator('#new-chore').click();
    const editor = page.locator('.chore-editor');
    const create = editor.getByRole('button', { name: 'Create chore' });
    const chore = 'Chore receipt ' + Date.now();
    await editor.locator('input[name=title]').fill('   ');
    await editor.locator('textarea').fill('Keep these notes');
    await create.click();
    await editor.getByRole('alert').filter({ hasText: 'Enter a chore name' }).waitFor({timeout:5000});
    assert.equal(await editor.locator('textarea').inputValue(), 'Keep these notes');
    await editor.locator('input[name=title]').fill(chore);
    let creations = 0;
    await page.route(url => url.searchParams.has('/create'), async route => {
      creations++;
      const response = await route.fetch();
      assert.equal((await response.json()).type, 'success');
      // Fail the first navigation lookup after the receipt, before the
      // refreshed page can replace the form.
      await page.evaluate(() => {
        const path = Object.getOwnPropertyDescriptor(URL.prototype, 'pathname');
        Object.defineProperty(URL.prototype, 'pathname', { ...path, get() {
          const name = path.get.call(this);
          if (name !== '/chores') return name;
          Object.defineProperty(URL.prototype, 'pathname', path);
          throw Error('Cannot refresh chores');
        } });
      });
      await route.fulfill({ response });
    });
    await create.click();
    await page.getByRole('alert').filter({hasText:/saved.*refresh/i}).waitFor({timeout:5000});
    assert.equal(await create.count(), 0);
    assert.equal(creations, 1);
    await page.reload({waitUntil:'networkidle'});
    const schedule = page.locator('article.schedule').filter({hasText:chore});
    assert.equal(await schedule.count(), 1);
    const pause = schedule.getByRole('button', {name:'Pause'});
    // The displayed plan must travel with the action. Simulate a restore
    // by giving the server an obsolete generation on the first request.
    await page.route(url => url.searchParams.has('/active'), async route => {
      const data = route.request().postData();
      assert.match(data, /name="planId"\r\n\r\n[^\r]+/);
      await route.continue({postData:data.replace(/(name="planId"\r\n\r\n)[^\r]+/, '$1replaced')});
    }, {times:1});
    await pause.click();
    await schedule.getByRole('alert').filter({hasText:/plan changed/i}).waitFor({timeout:5000});
    await page.evaluate(() => { window.scrollTo = () => { throw Error('Cannot restore viewport'); }; });
    await pause.click();
    await schedule.getByRole('alert').filter({hasText:/saved.*refresh/i}).waitFor({timeout:5000});
    await page.reload({waitUntil:'networkidle'});
    await schedule.getByRole('button', {name:'Resume'}).waitFor({timeout:5000});
    console.log('PASS: Task and Chore receipts, draft retention and stale plan rejection.');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
