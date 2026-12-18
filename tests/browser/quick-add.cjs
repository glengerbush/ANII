// Disposable server: DATABASE_PATH=:memory: npm run dev -- --port 5197
// Run with Playwright installed or NODE_PATH pointing to the bundled runtime.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const origin=process.env.TEST_ORIGIN??'http://127.0.0.1:5197';
(async()=>{
  const browser=await chromium.launch();
  try{
    // Exercise direct server rejections and network failures. The installed
    // worker intentionally accepts the same requests locally in offline.cjs.
    const page=await browser.newPage({serviceWorkers:'block'}),errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    const input=()=>page.getByLabel('Quick add',{exact:true});
    const button=()=>page.getByRole('button',{name:'Add task',exact:true});
    const snapshot=async()=> (await (await page.request.get(origin+'/api/mobile/backlog')).json()).data;
    const count=async title=>(await snapshot()).tasks.filter(task=>task.title===title).length;
    const submit=async()=>{
      const response=page.waitForResponse(r=>r.request().method()==='POST'&&r.url().includes('?/quickAdd'));
      await button().click();await (await response).finished();await page.waitForLoadState('networkidle');
      await page.waitForFunction(()=>!document.querySelector('form[action="?/quickAdd"] button').disabled);
    };
    await page.goto(origin+'/now');await page.waitForLoadState('networkidle');
    const title='Keep quick-add draft '+Date.now();
    await input().fill(title);
    // A transient read failure during mount must not count as clearing the draft.
    await page.addInitScript(()=>{
      if(sessionStorage.getItem('read-once'))return;
      const read=Storage.prototype.getItem;
      Storage.prototype.getItem=function(key){
        if(key.startsWith('anii:add:')){
          Storage.prototype.getItem=read;
          sessionStorage.setItem('read-once','1');
          throw Error('Cannot read drafts');
        }
        return read.call(this,key);
      };
    });
    await page.reload({waitUntil:'networkidle'});
    assert.equal(await page.evaluate(()=>sessionStorage.getItem('read-once')), '1');
    await page.reload({waitUntil:'networkidle'});
    assert.equal(await input().inputValue(),title,'Failed read must preserve the stored draft');
    // A restored PWA can still contain yesterday's form. The server correctly rejects it.
    await page.locator('form[action="?/quickAdd"] [name="planDate"]').evaluate(el=>el.value='2000-01-01');
    await submit();
    assert.equal(await input().inputValue(),title,'Rejected first submission must retain the task draft');
    assert.equal(await count(title),0);
    await page.getByRole('alert').filter({hasText:/date|day|refresh/i}).waitFor();
    await page.reload();await page.waitForLoadState('networkidle');
    assert.equal(await input().inputValue(),title,'Draft must survive reload');
    await submit();assert.equal(await count(title),1);assert.equal(await input().inputValue(),'');

    // Failed connections retain the draft and stay on Now; no automatic retry creates duplicates.
    const offlineTitle='Offline first add '+Date.now();await input().fill(offlineTitle);
    const action=url=>url.pathname==='/now'&&url.search==='?/quickAdd';
    await page.route(action,route=>route.abort('internetdisconnected'));
    await button().click();await page.getByRole('alert').filter({hasText:'Could not confirm'}).waitFor();
    assert.equal(await input().inputValue(),offlineTitle);assert.equal(await count(offlineTitle),0);
    assert.equal(new URL(page.url()).pathname,'/now');
    await page.unroute(action);await submit();assert.equal(await count(offlineTitle),1);assert.equal(await input().inputValue(),'');

    // A slow response keeps the input locked and prevents duplicate submissions.
    const slowTitle='Slow add '+Date.now();await input().fill(slowTitle);
    let release,started;const gate=new Promise(resolve=>release=resolve),seen=new Promise(resolve=>started=resolve);let posts=0;
    await page.route(action,async route=>{posts++;started();await gate;await route.continue();});
    const pending=submit();await seen;
    assert(await page.getByRole('button',{name:'Adding…',exact:true}).isDisabled());
    assert(await input().evaluate(el=>el.readOnly));
    await page.locator('form[action="?/quickAdd"]').evaluate(form=>form.requestSubmit());
    // Leaving and returning before acknowledgement must not unlock a second submit.
    const nav=label=>page.locator('.rail').getByRole('link',{name:label,exact:true}).click();
    await nav('Backlog');await page.locator('#backlog-title').waitFor();
    await nav('Now');await input().waitFor();
    const remounted=await input().evaluate(el=>({title:el.value,locked:el.readOnly}));
    await page.locator('form[action="?/quickAdd"]').evaluate(form=>form.requestSubmit());
    release();await pending;await page.unroute(action);
    assert.deepEqual(remounted,{title:slowTitle,locked:true},'Remounted form must share the pending save');
    assert.equal(await input().inputValue(),'','The remounted form clears only after success');
    await input().fill('Next draft');await page.reload();await page.waitForLoadState('networkidle');
    assert.equal(await input().inputValue(),'Next draft');
    assert.equal(posts,1);assert.equal(await count(slowTitle),1);

    // A profile changed in another window must not discard the text on rejection/refresh.
    const profileName='Quick-add profile '+Date.now();
    assert((await page.request.post(origin+'/settings?/createProfile',{headers:{origin},form:{name:profileName}})).ok());
    const profiles=(await (await page.request.get(origin+'/api/mobile/now')).json()).profiles;
    const otherId=profiles.find(p=>p.name===profileName).id;
    const profileTitle='Changed profile draft '+Date.now();await input().fill(profileTitle);
    assert((await page.request.post(origin+'/profile',{headers:{origin},form:{profileId:String(otherId)}})).ok());
    await submit();assert.equal(await input().inputValue(),profileTitle,'Profile refresh must keep the draft');
    assert.equal(await count(profileTitle),0);
    await page.getByRole('alert').filter({hasText:'profile changed'}).waitFor();
    await submit();assert.equal(await count(profileTitle),1);

    // Fresh opening: allow typing before hydration, but wait for safe submission handling.
    const startup=await browser.newPage({serviceWorkers:'block'});let startScripts;
    const scripts=new Promise(resolve=>startScripts=resolve);
    await startup.route('**/*',async route=>{if(route.request().resourceType()==='script')await scripts;await route.continue();});
    await startup.goto(origin+'/now',{waitUntil:'commit'});
    const startupInput=startup.getByLabel('Quick add',{exact:true}),startupTitle='Early add '+Date.now();
    await startupInput.fill(startupTitle);
    assert(await startup.getByRole('button',{name:'Add task',exact:true}).isDisabled());
    startScripts();await startup.waitForLoadState('networkidle');
    assert.equal(await startupInput.inputValue(),startupTitle,'Hydration must preserve early typing');
    await startup.getByRole('button',{name:'Add task',exact:true}).click();
    await startup.getByRole('button',{name:'Edit '+startupTitle,exact:true}).waitFor();assert.equal(await count(startupTitle),1);
    await startup.close();

    // The no-JavaScript form also returns rejected titles instead of discarding them.
    const native=await browser.newPage({javaScriptEnabled:false});await native.goto(origin+'/now');
    const nativeTitle='Native draft '+Date.now();await native.getByLabel('Quick add',{exact:true}).fill(nativeTitle);
    await native.locator('form[action="?/quickAdd"] [name="planDate"]').evaluate(el=>el.value='2000-01-01');
    await Promise.all([native.waitForNavigation(),native.locator('form[action="?/quickAdd"] button:enabled').click()]);
    assert.equal(await native.getByLabel('Quick add',{exact:true}).inputValue(),nativeTitle);
    assert.equal(await count(nativeTitle),0);await native.getByRole('alert').filter({hasText:'date changed'}).waitFor();
    await native.close();assert.deepEqual(errors,[]);
    console.log('PASS: stale date/profile rejection; retained draft across reload; failed connection and retry; slow request without duplicates; early typing/hydration; native form fallback');
  }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
