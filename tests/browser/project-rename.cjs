// Run against a disposable server. Cancel must drop the visible rename draft.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const origin=process.env.TEST_ORIGIN??'http://127.0.0.1:5197';
(async()=>{
  const browser=await chromium.launch();
  let resume;
  const hold=new Promise(resolve=>{resume=resolve;});
  try{
    const page=await browser.newPage({serviceWorkers:'block',extraHTTPHeaders:{origin}});
    page.setDefaultTimeout(5000);
    const name='Rename '+Date.now();
    await page.request.post(origin+'/projects?/create',{form:{name}});
    await page.goto(origin+'/projects',{waitUntil:'networkidle'});
    const pencil=page.locator('summary[aria-label="Rename '+name+'"]');
    const input=page.locator('.project-name-editor[open] input[name=name]');
    await pencil.click();
    await input.fill('Cancelled name');
    await page.getByRole('button',{name:'Cancel',exact:true}).click();
    await pencil.click();
    assert.equal(await input.inputValue(),name);
    await input.fill('Submitted name');
    await page.route(url=>url.searchParams.has('/rename'),async route=>{
      const response=await route.fetch();
      await hold;
      await route.fulfill({response});
    });
    const sent=page.waitForRequest(r=>r.url().includes('?/rename'));
    const save=page.getByRole('button',{name:'Save name'});
    await save.click();
    await sent;
    assert(await save.isDisabled());
    assert(!await input.isEditable());
    resume();
    await page.locator('summary[aria-label="Rename Submitted name"]').waitFor();
    console.log('PASS: project rename cancellation and delayed saves.');
  }finally{resume();await browser.close();}
})().catch(e=>{ console.error(e);process.exitCode=1;});
