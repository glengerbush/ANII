// Run against a disposable server. Hold the receipt while switching profiles in Settings.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const origin=process.env.TEST_ORIGIN??'http://127.0.0.1:5197';
(async()=>{
  const browser=await chromium.launch();
  try{
    const page=await browser.newPage({serviceWorkers:'block'});
    const profile='Capture '+Date.now();
    assert((await page.request.post(origin+'/settings?/createProfile',{headers:{origin},form:{name:profile}})).ok());
    await page.goto(origin+'/settings');await page.waitForLoadState('networkidle');
    const picker=page.locator('.rail select[name=profileId]'),original=await picker.inputValue();
    const input=page.locator('#capture');
    await page.getByRole('button',{name:'Open capture chat',exact:true}).click();
    async function switchTo(option,expected){
      await picker.selectOption(option);
      await page.waitForFunction(text=>document.querySelector('#capture').value===text,expected);
    }
    await input.fill('Original draft');
    await switchTo({label:profile},'');
    await input.fill('Other draft');
    await switchTo(original,'Original draft');
    for(const roundTrip of [true,false]){
      await input.fill('Test receipt');
      let release,started;
      const gate=new Promise(resolve=>release=resolve),seen=new Promise(resolve=>started=resolve);
      await page.route('**/chat/run',async route=>{
        started();await gate;
        await route.fulfill({contentType:'application/x-ndjson',body:'{"type":"saved","messageId":1}\n{"type":"done","result":{}}\n'});
      },{times:1});
      await page.getByRole('button',{name:'Send',exact:true}).click();await seen;
      await switchTo({label:profile},'Other draft');
      if(roundTrip)await switchTo(original,'Test receipt');
      release();await page.waitForFunction(()=>!document.querySelector('#capture').readOnly);
      assert.equal(await input.inputValue(),roundTrip?'':'Other draft','A receipt clears only its submitted revision');
    }
    await switchTo(original,'');
    console.log('PASS: Capture receipts clear remounted drafts and preserve other profiles');
  }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
