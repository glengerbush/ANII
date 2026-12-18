// Run against a disposable server: DATABASE_PATH=:memory: npm run dev -- --port 5197
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const origin=process.env.TEST_ORIGIN??'http://127.0.0.1:5197';
(async()=>{
 const browser=await chromium.launch({headless:true});
 try{
  const page=await browser.newPage({serviceWorkers:'block',extraHTTPHeaders:{origin},viewport:{width:1440,height:1100}});const errors=[];page.on('pageerror',error=>errors.push(error.message));
  const prefix=`Ordering ${Date.now()}`;
  const names=[`${prefix} show A`,`${prefix} hidden B`,`${prefix} show C`,`${prefix} hidden D`];const [a,b,c,d]=names;
  const navigate=async path=>{await page.goto(`${origin}${path}`);await page.waitForLoadState('networkidle');};
  for(const title of names)assert((await page.request.post(`${origin}/backlog?/create`,{form:{title}})).ok());
  await navigate(`/backlog?q=${encodeURIComponent(prefix)}`);
  const backlogGroup=group=>page.locator(`[data-backlog-group="${group}"]`);
  const order=async locator=>(await locator.locator('[data-drag-handle]').evaluateAll(els=>els.map(el=>el.getAttribute('aria-label').slice(5)))).filter(title=>title.startsWith(prefix));
  async function expectOrder(locator,expected){await page.waitForFunction(({selector,prefix,expected})=>JSON.stringify([...document.querySelectorAll(selector+' [data-drag-handle]')].map(el=>el.getAttribute('aria-label').slice(5)).filter(title=>title.startsWith(prefix)))===JSON.stringify(expected),{selector:locator,prefix,expected});}
  async function toggle(title,queued){await page.getByRole('button',{name:`${queued?'Queue up':'Unqueue'} ${title}`,exact:true}).click();await page.getByRole('button',{name:`${queued?'Unqueue':'Queue up'} ${title}`,exact:true}).waitFor();}
  async function keyboardMove(title,key){const handle=page.getByRole('button',{name:`Drag ${title}`,exact:true});await handle.focus();await handle.press('Space');await handle.press(key);await handle.press('Space');}
  assert.deepEqual(await order(backlogGroup('unqueued')),[d,c,b,a]);
  for(const title of [a,b,c])await toggle(title,true);
  await expectOrder('[data-backlog-group="queued"]',[a,b,c]);
  await keyboardMove(c,'Home');await expectOrder('[data-backlog-group="queued"]',[c,a,b]);
  await navigate('/now');await expectOrder('[data-section="also"][data-drop-section]',[c,a,b]);
  const picked=page.getByRole('button',{name:'Drag '+a,exact:true});
  await picked.press('Space');
  await picked.press('Tab');
  assert.equal(await picked.getAttribute('aria-pressed'),'false');
  const checkBlur=async()=>{
    await picked.press('Space');
    await page.locator('h1').first().click();
    assert.equal(await picked.getAttribute('aria-pressed'),'false');
  };
  await checkBlur();
  let moves=0;
  page.on('request',request=>{if(request.url().endsWith('?/move'))moves++;});
  await picked.press('Space');await picked.press('Space');
  const handle=await picked.boundingBox();
  const outside=await page.locator('h1').first().boundingBox();
  const last=await page.getByRole('button',{name:'Drag '+b,exact:true}).boundingBox();
  await page.mouse.move(handle.x+10,handle.y+10);await page.mouse.down();
  await page.mouse.move(last.x+10,last.y+last.height-2,{steps:8});
  await page.mouse.move(outside.x+10,outside.y+10);await page.mouse.up();
  assert.equal(await picked.getAttribute('aria-pressed'),'false');
  const drop=page.waitForRequest(r=>r.url().endsWith('?/move'));
  await keyboardMove(b,'ArrowUp');await expectOrder('[data-section="also"][data-drop-section]',[c,b,a]);
  assert.equal(moves,1,'Unchanged and out-of-bounds drops must not write a move');
  const payload=(await drop).postData();
  assert.match(payload,/name="moveVersion"\r\n\r\n0/);
  assert.match(payload,/name="anchorId"\r\n\r\n[0-9]+/);
  assert.match(payload,/name="edge"\r\n\r\nbefore/);
  await navigate(`/backlog?q=${encodeURIComponent(prefix)}`);await expectOrder('[data-backlog-group="queued"]',[c,b,a]);
  await checkBlur();
  await toggle(b,false);await expectOrder('[data-backlog-group="unqueued"]',[b,d]);
  // Pointer reorder of the unqueued group.
  const source=page.getByRole('button',{name:`Drag ${d}`,exact:true}),target=page.locator('[data-drag-item]').filter({has:page.getByRole('button',{name:`Drag ${b}`,exact:true})});
  await source.scrollIntoViewIfNeeded();await target.scrollIntoViewIfNeeded();const s=await source.boundingBox(),t=await target.boundingBox();
  await page.mouse.move(s.x+s.width/2,s.y+s.height/2);await page.mouse.down();await page.mouse.move(t.x+20,t.y+5,{steps:12});await page.mouse.up();
  await expectOrder('[data-backlog-group="unqueued"]',[d,b]);
  await toggle(b,true);await expectOrder('[data-backlog-group="queued"]',[c,a,b]);
  // A/C are visible; B must keep its position relative to other filtered-out tasks.
  await navigate(`/backlog?q=${encodeURIComponent(prefix+' show')}`);await keyboardMove(a,'Home');await expectOrder('[data-backlog-group="queued"]',[a,c]);
  await navigate(`/backlog?q=${encodeURIComponent(prefix)}`);await expectOrder('[data-backlog-group="queued"]',[a,c,b]);
  await navigate('/now');await keyboardMove(a,'ArrowLeft');await page.locator('[data-section="focus"][data-drop-section]').getByRole('button',{name:`Edit ${a}`,exact:true}).waitFor();
  await page.getByRole('button',{name:`Edit ${a}`,exact:true}).click();
  const card=page.locator('article.task-card').filter({has:page.getByRole('button',{name:`Close ${a}`,exact:true})});
  await card.getByRole('button',{name:'Save schedule',exact:true}).click();await page.waitForLoadState('networkidle');
  assert(await page.locator('[data-section="focus"][data-drop-section]').getByRole('textbox',{name:'Title',exact:true}).isVisible());
  await navigate(`/backlog?q=${encodeURIComponent(prefix)}`);await page.screenshot({path:'/tmp/anii-backlog-queue-desktop.png',fullPage:true});
  await page.setViewportSize({width:390,height:844});await page.screenshot({path:'/tmp/anii-backlog-queue-mobile.png',fullPage:true});
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));await page.setViewportSize({width:1440,height:1100});
  // Completed Calendar entries expose a truthful read-only schedule.
  await page.getByRole('checkbox',{name:`Complete ${c}`,exact:true}).click();await page.getByRole('checkbox',{name:`Complete ${c}`,exact:true}).waitFor({state:'hidden'});
  await navigate('/calendar');await page.locator('.scheduled-task').filter({hasText:c}).click();const dialog=page.getByRole('dialog');
  await dialog.getByText('Completed task schedule',{exact:true}).waitFor();assert.equal(await dialog.getByRole('button',{name:'Save',exact:true}).count(),0);
  assert(await dialog.getByRole('button',{name:'Remove schedule',exact:true}).isVisible());
  // Another profile has an independent order and no personal assignments from this test.
  const second=await browser.newPage({serviceWorkers:'block',extraHTTPHeaders:{origin}});await second.request.post(`${origin}/settings?/createProfile`,{form:{name:prefix}});
  await second.goto(`${origin}/backlog`);await second.waitForLoadState('networkidle');const select=second.getByRole('combobox',{name:'Active profile'}).first();const other=await select.locator('option').filter({hasText:prefix}).getAttribute('value');
  await second.request.post(`${origin}/profile`,{form:{profileId:other,returnTo:'/backlog'}});
  await second.goto(`${origin}/backlog?q=${encodeURIComponent(prefix)}`);await second.waitForLoadState('networkidle');
  assert.equal(await second.locator('[data-backlog-group="queued"] [data-drag-handle]').count(),0);
  const independent=await second.locator('[data-backlog-group="unqueued"] [data-drag-handle]').evaluateAll(els=>els.map(el=>el.getAttribute('aria-label').slice(5)));
  assert.deepEqual(independent,[d,b,a]);
  // The same Task can stay visible under a different Profile during a drag.
  // The first tab must cancel the pickup before the new Profile can move it.
  const shared=(await (await page.request.get(origin+'/api/mobile/backlog')).json()).data.tasks.find(t=>t.title===d);
  assert((await page.request.post(origin+'/backlog?/schedule',{form:{taskId:shared.id,assigneeId:'everyone'}})).ok());
  const ctx=await browser.newContext({extraHTTPHeaders:{origin},viewport:{width:1440,height:1100}});
  const owner=await ctx.newPage(),switcher=await ctx.newPage();
  await switcher.goto(origin+'/now');
  await switcher.getByRole('button',{name:'Sync status · Synced',exact:true}).waitFor();
  for(const [path,profile] of [['/now',prefix],['/backlog','Default']]){
    await owner.goto(origin+path,{waitUntil:'networkidle'});
    await owner.bringToFront();
    const dragged=owner.getByRole('button',{name:'Drag '+d,exact:true});
    await dragged.press('Space');
    assert.equal(await dragged.getAttribute('aria-pressed'),'true');
    await switcher.bringToFront();
    const [id]=await switcher.locator('select[aria-label="Active profile"]:visible').first().selectOption({label:profile});
    await owner.bringToFront();
    await owner.waitForFunction(id=>document.querySelector('.rail select').value===id,id);
    assert.equal(await dragged.getAttribute('aria-pressed'),'false');
  }
  await ctx.close();
  // A Profile switch can also happen after drop, while a content save
  // is still pending. Its refresh must cancel the move before submission.
  await navigate('/now');
  await page.getByRole('button',{name:'Edit '+d,exact:true}).click();
  let releaseEdit;
  const release=new Promise(resolve=>{releaseEdit=resolve;});
  const savedEdit=page.waitForResponse(r=>r.url().includes('?/edit'));
  await page.route(url=>url.searchParams.has('/edit'),async route=>{
    const response=await route.fetch();
    await release;
    await page.request.post(origin+'/profile',{form:{profileId:other,returnTo:'/now'}});
    await route.fulfill({response});
  },{times:1});
  const previousMoves=moves;
  await page.getByLabel('Notes',{exact:true}).fill('Changed during move');
  await keyboardMove(d,'ArrowLeft');
  await page.locator('[data-drop-section][data-section="also"][aria-busy="true"]').waitFor();
  releaseEdit();
  assert.equal((await savedEdit).status(),200);
  await page.waitForFunction(id=>document.querySelector('.rail select').value===id,other);
  await page.locator('[data-drop-section][data-section="also"][aria-busy="false"]').waitFor();
  assert.equal(moves,previousMoves,'Changing Profile during autosave must cancel the held move');

  assert.deepEqual(errors,[]);console.log('Queue browser flow passed: personal ordering, queue/unqueue, keyboard/pointer, shared Now order, filtering, Focus preservation, completed calendar, mobile.');
 }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
