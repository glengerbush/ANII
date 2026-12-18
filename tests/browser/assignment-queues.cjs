// Run only against the disposable in-memory server.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const origin=process.env.TEST_ORIGIN??'http://127.0.0.1:5197';
(async()=>{
 const browser=await chromium.launch({headless:true});
 try{
  const page=await browser.newPage({serviceWorkers:'block',extraHTTPHeaders:{origin}});page.setDefaultTimeout(10000);
  const errors=[];page.on('pageerror',error=>errors.push(error.message));
  const title=`Assignment ${Date.now()}`,otherName=`Other ${Date.now()}`;
  await page.request.post(origin+'/profile',{form:{intent:'create',name:otherName,returnTo:'/backlog'}});
  const state=await (await page.request.get(origin+'/api/mobile/backlog')).json();
  const owner=state.activeProfile.id,other=state.profiles.find(p=>p.name===otherName).id;
  await page.request.post(origin+'/backlog?/create',{form:{title}});
  const list=await (await page.request.get(origin+'/api/mobile/backlog')).json();const id=list.data.tasks.find(t=>t.title===title).id;
  await page.goto(origin+'/backlog');await page.waitForLoadState('networkidle');
  const card=page.locator(`[data-task-id="${id}"]`);
  await card.getByRole('button',{name:`Edit ${title}`,exact:true}).click();
  const date=card.getByLabel('Start date');
  await date.fill('2099-01-01');
  await card.getByRole('button',{name:'Save schedule'}).click();
  await card.getByRole('alert').filter({hasText:'Choose a profile or Everyone'}).waitFor();
  assert.equal(await date.inputValue(),'2099-01-01');
  assert.equal(await card.locator('.task-save [role=status]').innerText(),'Unsaved changes');
  await card.getByRole('button',{name:'Discard schedule changes'}).click();
  assert.equal(await date.inputValue(),'');
  await card.locator('select[name=assigneeId]').selectOption(String(other));
  // Selecting the assignee must save without a separate schedule submission.
  const ownerLabel=card.getByRole('button',{name:otherName+"'s queue",exact:true});
  await ownerLabel.waitFor();assert(await ownerLabel.isDisabled());
  async function mobileOwner(view){
    const result=await (await page.request.get(origin+'/api/mobile/'+view)).json();
    return result.data.tasks.find(task=>task.id===id).otherQueueOwner;
  }
  assert.equal(await mobileOwner('backlog'),otherName);
  async function queued(profile){const result=await (await page.request.get(origin+'/api/mobile/now',{headers:{cookie:`life_profile=${profile}`}})).json();return result.data.tasks.some(t=>t.id===id);}
  assert.equal(await queued(owner),false);assert.equal(await queued(other),true);
  async function open(){if(await card.getByRole('button',{name:`Edit ${title}`,exact:true}).count())await card.getByRole('button',{name:`Edit ${title}`,exact:true}).click();}
  async function assign(value){await open();const saved=page.waitForResponse(r=>r.url().includes('?/schedule')&&r.request().method()==='POST');await card.locator('select[name=assigneeId]').selectOption(value);assert((await saved).ok());await page.waitForLoadState('networkidle');}
  await assign('everyone');assert.equal(await queued(owner),true);assert.equal(await queued(other),true);
  await card.getByRole('button',{name:`Unqueue ${title}`,exact:true}).click();await card.getByRole('button',{name:`Queue up ${title}`,exact:true}).waitFor();
  assert.equal(await queued(owner),false);assert.equal(await queued(other),true);
  await open();assert.equal(await card.locator('select[name=assigneeId]').inputValue(),'everyone');
  await assign('none');assert.equal(await queued(owner),false);assert.equal(await queued(other),false);
  await assign(String(other));assert.equal(await queued(other),true);assert.equal(await queued(owner),false);
  assert(await ownerLabel.isDisabled());
  assert.equal(await card.locator('form[action*="/plan"]').count(),0);
  const projectName=title+' project';
  await page.request.post(origin+'/projects?/create',{form:{name:projectName}});
  const project=(await (await page.request.get(origin+'/api/mobile/projects')).json()).data.projects.find(p=>p.name===projectName);
  await page.request.post(origin+'/backlog?/addProject',{form:{taskId:String(id),projectId:String(project.id)}});
  await page.goto(origin+'/projects/'+project.id);await page.waitForLoadState('networkidle');
  await ownerLabel.waitFor();assert(await ownerLabel.isDisabled());
  assert.equal(await mobileOwner('project?id='+project.id),otherName);
  await page.setViewportSize({width:375,height:812});
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  const otherContext=await browser.newContext({serviceWorkers:'block',extraHTTPHeaders:{origin}});
  await otherContext.request.post(origin+'/profile',{form:{profileId:String(other)}});
  await otherContext.request.post(origin+'/now?/remove',{form:{id:String(id),profileId:String(other),planDate:state.currentDate}});
  await page.reload();await page.waitForLoadState('networkidle');
  const queue=card.getByRole('button',{name:`Queue up ${title}`,exact:true});
  await queue.waitFor();assert(await queue.isEnabled());
  await otherContext.request.post(origin+'/backlog?/schedule',{form:{taskId:String(id),assigneeId:String(other),startDate:'2099-01-01'}});
  await page.reload();await page.waitForLoadState('networkidle');await queue.waitFor();
  await queue.click();await card.getByRole('button',{name:`Unqueue ${title}`,exact:true}).waitFor();
  assert.equal(await queued(owner),true);assert.equal(await queued(other),true);
  await otherContext.close();
  assert.deepEqual(errors,[]);console.log('Passed: personal and shared queues, disabled owner labels in Backlog and Projects, daily dismissal, future schedules.');
 }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
