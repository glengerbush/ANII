// Run against a disposable server. Set BROWSER=webkit for iPhone-sized WebKit.
const {chromium,webkit}=require('playwright');
const assert=require('node:assert/strict');
const origin=process.env.TEST_ORIGIN??'http://127.0.0.1:5197';
(async()=>{
  const engine=process.env.BROWSER==='webkit'?webkit:chromium;
  const browser=await engine.launch(process.env.WEBKIT_PATH&&engine===webkit?{executablePath:process.env.WEBKIT_PATH}:{});
  try{
    const mobile={serviceWorkers:'block',viewport:{width:375,height:812},isMobile:true,hasTouch:true};
    const page=await browser.newPage(mobile);
    const prefix='Tap '+Date.now();
    const projects=async()=> (await (await page.request.get(origin+'/api/mobile/projects')).json()).data.projects;
    for(let i=(await projects()).length;i<10;i++){
      const seed=await page.request.post(origin+'/projects?/create',{headers:{origin,accept:'text/html'},form:{name:prefix+' seed '+i},maxRedirects:0});
      assert.equal(seed.status(),303);
    }
    assert.equal((await page.goto(origin+'/projects')).status(),200);
    await page.waitForLoadState('networkidle');
    const field=page.locator('#project-name'),button=page.getByRole('button',{name:'Create',exact:true});
    async function tap(locator){
      const box=await locator.boundingBox();assert(box);
      await page.touchscreen.tap(box.x+box.width/2,box.y+box.height/2);
    }
    // Tap the visible surface without Playwright auto-scrolling past an overlapping link.
    for(const y of [0,60,130,215]){
      await page.evaluate(y=>window.scrollTo(0,y),y);
      for(const locator of [field,button]){
        const hit=await locator.evaluate(el=>{const r=el.getBoundingClientRect();const target=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return target===el?'OK':target?.className;});
        assert.equal(hit,'OK','Underlying project intercepted a touch on the sticky form');
      }
    }
    await tap(field);assert(await field.evaluate(el=>document.activeElement===el));
    await page.keyboard.type(prefix);
    const response=page.waitForResponse(r=>r.request().method()==='POST'&&r.url().includes('?/create'));
    await tap(button);await (await response).finished();
    await page.getByRole('heading',{name:prefix,exact:true}).waitFor();
    assert.equal((await projects()).filter(p=>p.name===prefix).length,1);
    await page.getByText('Created “'+prefix+'”.',{exact:true}).waitFor();
    const action=url=>url.pathname==='/projects'&&url.search==='?/create';
    const retry=prefix+' retry';
    await field.fill(retry);
    await page.route(action,route=>route.abort('internetdisconnected'));
    await tap(button);
    await page.getByRole('alert').filter({hasText:'Could not confirm'}).waitFor();
    assert.equal(await field.inputValue(),retry);
    assert(!(await projects()).some(p=>p.name===retry));
    await page.unroute(action);
    await tap(button);
    await page.getByText('Created “'+retry+'”.',{exact:true}).waitFor();
    assert.equal((await projects()).filter(p=>p.name===retry).length,1);
    await field.fill(retry);await tap(button);
    await page.getByRole('alert').filter({hasText:'already exists'}).waitFor();
    assert.equal(await field.inputValue(),retry);
    // Before JS loads, the first tap must still submit the server-rendered form.
    const native=await browser.newPage({...mobile,javaScriptEnabled:false});
    await native.goto(origin+'/projects');
    const early=prefix+' startup';
    await native.locator('#project-name').fill(early);
    await Promise.all([native.waitForNavigation(),native.getByRole('button',{name:'Create',exact:true}).tap()]);
    assert.equal((await projects()).filter(p=>p.name===early).length,1);
    console.log('PASS: sticky controls receive first touch, create once with or without JS, retain failed requests, retry and report duplicates.');
  }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
