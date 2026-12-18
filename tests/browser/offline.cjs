// Run against a disposable production build, not the development server.
const { chromium, webkit } = require('playwright');
const assert = require('node:assert/strict');
const http = require('node:http');
const server = process.env.TEST_ORIGIN ?? 'http://127.0.0.1:5197';
// WebKit's emulated offline mode also blocks service workers. Cut the
// connection at the test server instead so the installed worker still runs.
let cut = false;
const proxy = http.createServer((req, res) => {
  if (cut) {
    res.destroy();
    return;
  }
  // The proxy uses a random port to simulate outages. Forward same-origin
  // forms as same-origin on the configured server, preserving foreign origins.
  const headers = { ...req.headers };
  if (headers.origin === 'http://127.0.0.1:' + proxy.address().port) headers.origin = new URL(server).origin;
  const out = http.request(new URL(req.url, server), { method: req.method, headers }, (upstream) => {
    res.writeHead(upstream.statusCode, upstream.headers);
    upstream.pipe(res);
  });
  out.on('error', () => res.destroy());
  req.pipe(out);
});
(async () => {
  const apple = process.env.BROWSER === 'webkit';
  if (apple) await new Promise((ok) => proxy.listen(0, '127.0.0.1', ok));
  const origin = apple ? 'http://127.0.0.1:' + proxy.address().port : server;
  const browser = await (apple ? webkit : chromium).launch(
    apple && process.env.WEBKIT_PATH ? { executablePath: process.env.WEBKIT_PATH } : {},
  );
  const ctx = await browser.newContext(
    apple ? { isMobile: true, hasTouch: true, viewport: { width: 375, height: 812 } } : {},
  );
  async function disconnect(value) {
    if (apple) cut = value;
    else await ctx.setOffline(value);
    if (!value) await page.evaluate(() => window.dispatchEvent(new Event('online')));
  }
  let page;
  const pageErrors = [];
  async function open(path) {
    if (page) await page.close();
    page = await ctx.newPage();
    page.setDefaultTimeout(17000);
    page.on('pageerror', (e) => pageErrors.push(e.stack || e.message));
    if (process.env.DEBUG_SW) {
      page.on('requestfailed', (r) => console.log('failed', r.url(), r.failure()));
      page.on('console', (m) => console.log(m.text().slice(0, 150)));
      page.on('response', (r) => {
        if (!r.ok() || r.request().method() === 'POST') console.log(r.status(), r.url(), r.fromServiceWorker());
      });
    }
    await page.goto(origin + path, { waitUntil: 'domcontentloaded' });
  }
  const stamp = Date.now(),
    title = 'Offline ' + stamp,
    project = 'Local project ' + stamp;
  const synced = () => page.getByRole('button', { name: 'Sync status · Synced', exact: true }).waitFor();
  try {
    await open('/now');
    await synced();
    assert(await page.evaluate(() => !!navigator.serviceWorker.controller));
    await page.evaluate(() => localStorage.setItem('anii:task-draft:v1:1', JSON.stringify({title:'Earlier plan'})));
    await page.getByRole('button', { name: 'Sync status · Synced', exact: true }).click();
    const older = page.getByRole('button', { name: 'Export older drafts' });
    await older.waitFor();
    if (!apple) {
      const download = page.waitForEvent('download');
      await older.click();
      const file = await (await download).path();
      const exported = JSON.parse(require('node:fs').readFileSync(file, 'utf8'));
      assert.deepEqual(exported, [{ key: 'anii:task-draft:v1:1', draft: { title: 'Earlier plan' } }]);
    }
    await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
    await disconnect(true);
    await open('/now');
    const peer = await ctx.newPage();
    await peer.goto(origin + '/backlog', { waitUntil:'domcontentloaded' });
    await peer.getByRole('heading',{name:'Backlog',exact:true}).first().waitFor();
    await page.bringToFront();
    await page.getByLabel('Quick add', { exact: true }).fill(title);
    await page.getByRole('button', { name: 'Add task', exact: true }).click();
    const task = () => page.getByRole('button', { name: 'Edit ' + title, exact: true });
    await task().waitFor();
    await peer.bringToFront();
    await peer.getByRole('button',{name:'Edit '+title,exact:true}).waitFor();
    await peer.close();
    await open('/backlog');
    await task().waitFor();
    await open('/projects');
    await page.locator('#project-name').fill(project);
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    const card = page.getByRole('link', { name: project, exact: true });
    await card.waitFor();
    const url = new URL(await card.getAttribute('href'), origin);
    await open(url.pathname);
    await page.locator('#project-task-title').fill(title + ' linked');
    await page.locator('#project-task-title').press('Enter');
    await page.getByRole('button', { name: 'Edit ' + title + ' linked' }).waitFor();
    const filtered = await ctx.newPage();
    const projectUrl = origin + '/backlog?project=' + url.pathname.split('/').at(-1);
    await filtered.goto(projectUrl);
    const linked = filtered.getByRole('button', {name: 'Edit ' + title + ' linked', exact: true});
    await linked.waitFor();
    await page.bringToFront();
    for (const path of ['/calendar', '/chores', '/completed', '/projects', '/now']) {
      await open(path);
      await page.locator('h1').first().waitFor();
      assert(!/error|not found/i.test(await page.locator('h1').first().innerText()));
    }
    await task().waitFor();
    // Reconnect while the newly created Task still has a dirty draft.
    // Its numeric ID changes as the server accepts the create.
    await task().click();
    const notes = page.getByLabel('Notes', { exact: true });
    await notes.fill('Before first sync');
    await disconnect(false);
    await synced();
    await page.locator('article[data-task-id]').filter({ has: notes }).waitFor();
    assert.equal(await notes.inputValue(), 'Before first sync');
    await page.getByLabel('Title', { exact: true }).press('Enter');
    await task().waitFor();
    await synced();
    const api = async (view) => (await (await ctx.request.get(origin + '/api/mobile/' + view)).json()).data;
    const stored = (await api('now')).tasks.filter((t) => t.title === title);
    assert.equal(stored.length, 1);
    assert.equal(stored[0].details, 'Before first sync');
    const matches = (await api('projects')).projects.filter((p) => p.name === project);
    assert.equal(matches.length, 1);
    await filtered.bringToFront();
    await filtered.waitForFunction(id => document.querySelector('#filter-project').value === String(id), matches[0].id);
    await linked.waitFor();
    await filtered.locator('#filter-q').fill('linked');
    await filtered.waitForURL(url => url.searchParams.get('q') === 'linked');
    assert.equal(await filtered.locator('#filter-project').inputValue(), String(matches[0].id));
    await filtered.reload();
    await linked.waitFor();
    assert.equal(await filtered.locator('#filter-project').inputValue(), String(matches[0].id));
    await filtered.close();
    await page.bringToFront();
    assert.equal(
      (await api('project?id=' + matches[0].id)).tasks.filter((t) => t.title === title + ' linked').length,
      1,
    );
    await disconnect(true);
    // The installed worker must reject ambiguous IDs before flattening a form.
    const repeated = await page.evaluate(async id => {
      const body = new FormData();
      body.append('taskId', String(id));
      body.append('taskId', String(id));
      body.set('planned', 'false');
      const result = await fetch('/backlog?/plan', {method: 'POST', body, headers: {'x-sveltekit-action': 'true'}});
      return {status: result.status, type: (await result.json()).type};
    }, stored[0].id);
    assert.deepEqual(repeated, {status: 400, type: 'failure'});
    await task().click();
    const local = title + ' local',
      remote = title + ' remote';
    const edit = page.getByLabel('Title', { exact: true });
    const effort = page.getByLabel('Remaining effort (hours)', { exact: true });
    await effort.fill('8761');
    await effort.press('Enter');
    await page.locator('[data-task-autosave] [role="alert"]').first().waitFor();
    assert.equal(await effort.inputValue(), '8761');
    await effort.fill('1.125');
    await edit.fill(local);
    await edit.press('Enter');
    await page.getByRole('button', { name: 'Edit ' + local, exact: true }).waitFor();
    const response = await fetch(server + '/api/mobile/backlog', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-anii-client': 'android-v1' },
      body: JSON.stringify({ action: 'edit', fields: { id: String(stored[0].id), title: remote } }),
    });
    assert.equal(response.status, 200);
    await disconnect(false);
    const conflict = () => page.getByRole('button', { name: /Sync status · 1 to review/ });
    await conflict().waitFor();
    await open('/now');
    await conflict().click();
    const review = page.getByRole('dialog');
    async function finishReview() {
      // The centered dialog moves as pending changes disappear.
      await review.getByRole('button', { name: 'Export pending changes' }).waitFor({ state: 'hidden' });
      await review.getByRole('button', { name: 'Close' }).click();
      await review.waitFor({ state: 'hidden' });
      await synced();
    }
    assert((await review.innerText()).includes(remote));
    await review.getByLabel('Edit result').fill(title + ' resolved');
    await review.getByRole('button', { name: 'Keep mine' }).click();
    await finishReview();
    const resolved = (await api('now')).tasks.find((t) => t.id === stored[0].id);
    assert.equal(resolved.title, title + ' resolved');
    assert.equal(resolved.remaining_effort_minutes, 68);

    // A pending editor value from before the deletion must not replace the
    // final draft when the conflict becomes visible.
    await disconnect(true);
    let previous = resolved.title;
    for (const suffix of [' first draft', ' final draft']) {
      await page.getByRole('button', { name: 'Edit ' + previous, exact: true }).click();
      const titleField = page.getByLabel('Title', { exact: true });
      previous = title + suffix;
      await titleField.fill(previous);
      await titleField.press('Enter');
      await page.getByRole('button', { name: 'Edit ' + previous, exact: true }).waitFor();
    }
    const deletion = await fetch(server + '/api/mobile/backlog', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-anii-client': 'android-v1' },
      body: JSON.stringify({ action: 'deleteTask', fields: { id: String(resolved.id) } }),
    });
    assert.equal(deletion.status, 200);
    await disconnect(false);
    await conflict().click();
    assert.equal(await review.getByLabel('Edit result').inputValue(), previous);
    await review.getByRole('button', { name: 'Save as new' }).click();
    await finishReview();
    const recovered = (await api('backlog')).tasks.filter((t) =>
      [title + ' first draft', previous].includes(t.title),
    );
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].title, previous);
    assert.equal(recovered[0].remaining_effort_minutes, 68);
    // A background pull while the rename editor is open must preserve its
    // original name as well as the unsaved input.
    const id = String(matches[0].id);
    const peerProject = async (action, fields) => {
      const response = await fetch(server + '/api/mobile/projects', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-anii-client': 'android-v1' },
        body: JSON.stringify({ action, fields: { id, ...fields } }),
      });
      assert.equal(response.status, 200);
    };
    await page.goto(origin + '/projects/' + id);
    await synced();
    await page.locator('.project-name-editor summary').click();
    const rename = page.locator('.project-rename-form input[name=name]');
    await rename.fill(project + ' local');
    await peerProject('rename', { name: project + ' remote', baseName: project });
    await page.evaluate(() => window.dispatchEvent(new Event('anii-sync')));
    await page.getByRole('heading', { name: project + ' remote', exact: true }).waitFor();
    assert.equal(await rename.inputValue(), project + ' local');
    await rename.press('Enter');
    await conflict().click();
    await review.getByRole('button', { name: 'Use server' }).click();
    await finishReview();

    const complete = page.getByRole('button', { name: 'Mark complete', exact: true });
    const reopen = page.getByRole('button', { name: 'Reopen project', exact: true });
    await complete.click();
    await reopen.waitFor();
    assert.equal(await page.locator('#project-task-title').count(), 0);
    await synced();
    await reopen.click();
    await complete.waitFor();
    await synced();

    await disconnect(true);
    await page.locator('#project-task-title').fill(title + ' orphan');
    await page.locator('#project-task-title').press('Enter');
    await page.getByRole('button', { name: 'Edit ' + title + ' orphan' }).waitFor();
    const alternative = project + ' replacement';
    if (apple) await peerProject('create', { name: alternative });
    await peerProject('delete', {});
    await disconnect(false);
    await page.waitForURL('**/projects');
    await conflict().click();
    if (apple) {
      await review.getByLabel('Replacement project').selectOption({ label: alternative });
      await review.getByRole('button', { name: 'Save in project' }).click();
    } else {
      await review.getByRole('button', { name: 'Save without project' }).click();
    }
    await finishReview();
    const rescued = (await api('backlog')).tasks.filter((t) => t.title === title + ' orphan');
    assert.equal(rescued.length, 1);
    if (apple) {
      const replacement = (await api('projects')).projects.find((p) => p.name === alternative);
      assert.deepEqual(rescued[0].project_ids, [replacement.id]);
    } else assert.deepEqual(rescued[0].project_ids, []);
    const profile = 'Sam ' + stamp;
    const peerProfile = async (action, fields) => {
      const response = await fetch(server + '/api/mobile/settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-anii-client': 'android-v1' },
        body: JSON.stringify({ action, fields }),
      });
      assert.equal(response.status, 200);
    };
    await peerProfile('createProfile', { name: profile });
    await page.goto(origin + '/backlog');
    await synced();
    await page.getByRole('button', { name: 'Edit ' + rescued[0].title, exact: true }).click();
    const assignment = page.locator('.task-details select[name=assigneeId]');
    await assignment.locator('option').filter({ hasText: profile }).waitFor({ state: 'attached' });
    await disconnect(true);
    const [profileId] = await assignment.selectOption({ label: profile });
    await page.locator('article[data-task-id]').filter({ has: assignment }).getByText('Pending', { exact: true }).waitFor();
    await peerProfile('deleteProfile', { profileId, confirmation: profile });
    await disconnect(false);
    await conflict().click();
    await review.getByLabel('Replace assignee').selectOption({ label: 'Everyone' });
    await review.getByRole('button', { name: 'Replace assignee' }).click();
    await finishReview();
    const reassigned = (await api('now')).tasks.find((t) => t.id === rescued[0].id);
    assert.equal(reassigned.assignee_id, null);

    // A sync while the Schedule picker is open cannot turn an old assignment
    // into a new deliberate replacement when only the date was edited.
    await open('/calendar');
    const slot = page.locator('.scheduled-task').filter({ hasText: reassigned.title });
    await slot.click();
    const picker = page.locator('.schedule-picker');
    const selectedDay = picker.locator('input[type=date]');
    const tomorrow = new Date(reassigned.start_date + 'T12:00:00Z');
    tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    const edited = tomorrow.toISOString().slice(0, 10);
    await selectedDay.fill(edited);
    const moved = await fetch(server + '/api/mobile/backlog', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-anii-client': 'android-v1' },
      body: JSON.stringify({ action: 'schedule', fields: { taskId: String(reassigned.id), assigneeId: '1' } }),
    });
    assert.equal(moved.status, 200);
    await page.evaluate(() => window.dispatchEvent(new Event('anii-sync')));
    await slot.filter({hasText:'Default'}).waitFor();
    await picker.getByRole('button', { name:'Save', exact:true }).click();
    await picker.getByRole('alert').filter({hasText:'schedule changed'}).waitFor();
    assert.equal(await selectedDay.inputValue(), edited);
    const latest = (await api('now')).tasks.find(t=>t.id === reassigned.id);
    assert.equal(latest.assignee_id, 1);
    assert.equal(latest.start_date, reassigned.start_date);
    await picker.getByRole('button', { name:'Close schedule picker' }).click();

    const sameName = 'Shared ' + stamp;
    await open('/projects');
    await synced();
    await disconnect(true);
    await page.locator('#project-name').fill(sameName);
    await page.locator('#project-name').press('Enter');
    await page.getByRole('link', {name:sameName, exact:true}).click();
    await page.locator('#project-task-title').fill(title+' reuse');
    await page.locator('#project-task-title').press('Enter');
    await page.getByRole('button', {name:'Edit '+title+' reuse', exact:true}).waitFor();
    await peerProject('create',{name:sameName});
    await disconnect(false);
    await conflict().click();
    const reuseReview = page.getByRole('dialog');
    await reuseReview.getByRole('button',{name:'Use existing “'+sameName+'”'}).click();
    await page.waitForURL('**/projects');
    if(await reuseReview.isVisible()) await reuseReview.getByRole('button', { name:'Close' }).click();
    await synced();
    const reused = (await api('projects')).projects.filter(p=>p.name===sameName);
    assert.equal(reused.length,1);
    assert.deepEqual((await api('project?id='+reused[0].id)).tasks.map(t=>t.title), [title+' reuse']);

    // A first upload replaces the numeric Chore ID while the editor is open.
    await open('/chores');
    await synced();
    await disconnect(true);
    const choreName = 'Dishes ' + stamp;
    await page.locator('#new-chore').click();
    await page.locator('.chore-editor input[name=title]').fill(choreName);
    await page.getByRole('button', { name: 'Create chore', exact: true }).click();
    const editChore = page.locator('article.schedule').filter({hasText:choreName}).getByRole('button',{name:'Edit', exact:true});
    await editChore.click();
    const temporaryId = await editChore.getAttribute('id');
    const choreNotes = page.locator('.chore-editor textarea[name=notes]');
    await choreNotes.fill('Keep this draft');
    await disconnect(false);
    await synced();
    await page.waitForFunction(id => !document.getElementById(id), temporaryId);
    assert.equal(await choreNotes.inputValue(), 'Keep this draft');
    await page.getByRole('button', {name:'Save chore',exact:true}).click();
    await page.locator('.chore-editor').waitFor({state:'detached'});
    await synced();
    assert.deepEqual((await api('chores')).chores.filter(c=>c.title===choreName).map(c=>c.notes), ['Keep this draft']);

    // A peer tab can switch Profiles offline while the first tab has an unsaved draft.
    const writer = 'Writer ' + stamp;
    const destination = project + ' attribution';
    await peerProfile('createProfile', { name: writer });
    // A title edit can start a new writer. The Schedule keeps its first writer
    // and the observed version, even after a remount and a peer change.
    await open('/backlog');
    await synced();
    const unscheduled = 'Schedule draft ' + stamp;
    await page.locator('#backlog-title').fill(unscheduled);
    await page.locator('#backlog-title').press('Enter');
    await page.getByRole('button',{name:'Edit '+unscheduled,exact:true}).click();
    await synced();
    const draftDate=page.getByLabel('Start date',{exact:true});
    const saveDate=page.getByRole('button',{name:'Save schedule',exact:true});
    const discardDate=page.getByRole('button',{name:'Discard schedule changes',exact:true});
    const assigned=page.locator('.task-details select[name=assigneeId]');
    const switcher=await ctx.newPage();
    await switcher.goto(origin+'/backlog');
    async function switchTo(label) {
      await switcher.bringToFront();
      const [id]=await switcher.locator('select[aria-label="Active profile"]:visible').first().selectOption({label});
      await page.bringToFront();
      await page.waitForFunction(id=>document.querySelector('.rail select').value===id,id);
    }
    // A Profile handoff must refresh the visible editor and baseline together.
    // Previously the first title keystroke reverted a peer's newly saved Notes.
    const draftTitle=page.getByLabel('Title',{exact:true});
    const draftNotes=page.getByLabel('Notes',{exact:true});
    const peerNotes='Peer notes '+stamp;
    await switcher.getByRole('button',{name:'Edit '+unscheduled,exact:true}).click();
    const peerField=switcher.getByLabel('Notes',{exact:true});
    await peerField.fill(peerNotes);
    await peerField.blur();
    await switcher.locator('.task-save').getByText('Saved',{exact:true}).waitFor();
    await switcher.getByRole('button',{name:'Sync status · Synced',exact:true}).waitFor();
    await switcher.goto(origin+'/now');
    await switchTo(writer);
    assert.equal(await draftNotes.inputValue(),peerNotes);
    await draftTitle.fill(unscheduled+' renamed');
    await draftTitle.blur();
    await page.locator('.task-save').getByText('Saved',{exact:true}).waitFor();
    await synced();
    assert.equal((await api('backlog')).tasks.find(t=>t.title===unscheduled+' renamed').details,peerNotes);
    // An invalid title keeps the draft pending even on a slow Profile switch.
    await draftTitle.fill('');
    await switchTo('Default');
    await page.getByRole('alert').filter({hasText:'Switch back to '+writer}).waitFor();
    assert(await draftTitle.isDisabled());
    assert(await draftNotes.isDisabled());
    assert(await page.locator('select[name=duration]').isDisabled());
    await switchTo(writer);
    assert.equal(await draftTitle.inputValue(),'');
    await draftTitle.fill(unscheduled);
    await draftTitle.blur();
    await page.locator('.task-save').getByText('Saved',{exact:true}).waitFor();
    await synced();
    assert.equal((await api('backlog')).tasks.find(t=>t.title===unscheduled).details,peerNotes);
    await switchTo('Default');
    await page.bringToFront();
    await disconnect(true);
    await draftDate.fill('2030-01-20');
    await switchTo(writer);
    await page.getByRole('alert').filter({hasText:'Switch back to Default'}).waitFor();
    await draftTitle.fill(unscheduled+' changed');
    assert.equal(await draftDate.inputValue(),'2030-01-20');
    assert(await saveDate.isDisabled());
    assert(await assigned.isDisabled());
    await draftTitle.fill(unscheduled);
    await page.reload();
    await draftDate.waitFor();
    assert.equal(await draftDate.inputValue(),'2030-01-20');
    assert(await saveDate.isDisabled());
    await switchTo('Default');
    assert.equal(await draftDate.inputValue(),'2030-01-20');
    assert(await saveDate.isEnabled());
    await disconnect(false);
    await synced();
    const draftTask=(await api('backlog')).tasks.find(t=>t.title===unscheduled);
    assert.equal(draftTask.start_date,null);
    const peerSchedule=await fetch(server+'/api/mobile/backlog',{
      method:'POST',headers:{'content-type':'application/json','x-anii-client':'android-v1'},
      body:JSON.stringify({action:'schedule',fields:{taskId:String(draftTask.id),startDate:'2030-01-22',assigneeId:'everyone'}}),
    });
    assert.equal(peerSchedule.status,200);
    await page.evaluate(()=>window.dispatchEvent(new Event('anii-sync')));
    await page.getByRole('button',{name:'Remove schedule',exact:true}).waitFor();
    await assigned.selectOption('everyone');
    await page.getByRole('alert').filter({hasText:'schedule changed'}).waitFor();
    assert.equal(await draftDate.inputValue(),'2030-01-20');
    await discardDate.click();
    assert.equal(await draftDate.inputValue(),'2030-01-22');
    await draftDate.fill('2030-01-23');
    await switchTo(writer);
    await discardDate.click();
    assert.equal(await draftDate.inputValue(),'2030-01-22');
    await switchTo('Default');
    await switcher.close();
    await synced();
    await page.reload();
    await synced();
    assert.equal(await draftDate.count(),0);
    await peerProject('create', { name: destination });
    await page.goto(origin + '/projects');
    await page.evaluate(() => window.dispatchEvent(new Event('anii-sync')));
    await page.getByRole('link', { name: destination, exact: true }).click();
    for (const [selector, path, nextProfile] of [
      ['#project-task-title', null, writer],
      ['#backlog-title', '/backlog', 'Default'],
      ['#quick-title', '/now', writer],
    ]) {
      if (path) await page.goto(origin + path);
      const draft = title + ' attributed ' + selector;
      const field = page.locator(selector);
      await field.fill(draft);
      const switchTab = await ctx.newPage();
      await switchTab.goto(origin + '/now');
      const pick = switchTab.locator('select[aria-label="Active profile"]:visible').first();
      await pick.locator('option').filter({ hasText: nextProfile }).waitFor({ state: 'attached' });
      await disconnect(true);
      const [writerId] = await pick.selectOption({ label: nextProfile });
      await page.bringToFront();
      await page.waitForFunction(([field, id]) =>
        document.querySelector(field)?.form?.querySelector('[name=profileId]')?.value === id,
        [selector, writerId]);
      await field.press('Enter');
      await page.getByRole('alert').filter({ hasText: 'profile changed' }).waitFor();
      assert.equal(await field.inputValue(), draft);
      await switchTab.close();
      await page.reload();
      await page.waitForFunction(([field, text]) => document.querySelector(field)?.value === text, [selector, draft]);
      await field.press('Enter');
      await page.getByRole('button', { name: 'Edit ' + draft, exact: true }).waitFor();
      await disconnect(false);
      await synced();
      const attributed = (await api('backlog')).tasks.filter((t) => t.title === draft);
      assert.equal(attributed.length, 1);
      assert.equal(attributed[0].creator_id, Number(writerId));
    }
    assert.deepEqual(pageErrors, [], 'No uncaught errors during offline navigation');
    console.log('PASS: offline cold starts, linked work, conflict review, Task recovery, completed Projects, Schedule protection, Project reuse, deleted Profiles and cross-tab attribution.');
  } catch (e) {
    console.error(
      page.url(),
      (
        await page
          .locator('body')
          .innerText({ timeout: 2000 })
          .catch(() => '')
      ).slice(0, 800),
    );
    throw e;
  } finally {
    await browser.close();
    if (apple) proxy.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
