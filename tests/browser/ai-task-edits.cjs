// Run against a disposable server: DATABASE_PATH=:memory: npm run dev -- --port 5197
// Requires Playwright; mocks model output only, using real lookups, review, and acceptance.
const {chromium}=require('playwright');
const http=require('node:http');
const assert=require('node:assert/strict');
const origin=process.env.TEST_ORIGIN??'http://127.0.0.1:5197';
(async()=>{
  let taskId,date;
  const mock=http.createServer(async(req,res)=>{
    if(req.url==='/v1/models'){res.setHeader('content-type','application/json');res.end(JSON.stringify({data:[{id:'fixture'}]}));return;}
    let body='';for await(const chunk of req)body+=chunk;
    const input=JSON.parse(body),lookedUp=input.messages.some(m=>m.role==='tool');
    res.writeHead(200,{'content-type':'text/event-stream'});
    const delta=lookedUp?{content:JSON.stringify({projects:[{ref:'home',name:'Browser renovation'}],updates:[{id:taskId,changes:{title:'Updated shelf',details:'Reviewed notes',duration:'1h',dueAt:date,remainingEffortMinutes:90,leadTimeDays:2,projectIds:['home'],schedule:{startDate:date,assigneeId:null}}}],tasks:[{ref:'prep',title:'Browser preparation',projectIds:['home']}],dependencies:[{task:taskId,prerequisite:'prep'}]})}:{tool_calls:[{index:0,id:'lookup',type:'function',function:{name:'get_tasks',arguments:JSON.stringify({ids:[taskId]})}}]};
    res.end(`data: ${JSON.stringify({choices:[{index:0,delta,finish_reason:lookedUp?'stop':'tool_calls'}]})}\n\ndata: [DONE]\n\n`);
  });
  await new Promise(resolve=>mock.listen(11436,'127.0.0.1',resolve));
  const browser=await chromium.launch({headless:true});
  try{
    const page=await browser.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
    const api=async(view,action,fields)=>page.request.post(`${origin}/api/mobile/${view}`,{headers:{'x-anii-client':'android-v1'},data:{action,fields}});
    const settings=await api('settings','save',{aiUrl:'http://127.0.0.1:11436',model:'fixture'});assert(settings.ok(),await settings.text());
    const created=await api('backlog','create',{title:'Original shelf'});assert(created.ok(),await created.text());
    let snapshot=await (await page.request.get(`${origin}/api/mobile/backlog`)).json();
    taskId=snapshot.data.tasks.find(t=>t.title==='Original shelf').id;date=snapshot.currentDate;
    await page.goto(`${origin}/backlog`);await page.waitForLoadState('networkidle');await page.getByRole('button',{name:'Open capture chat',exact:true}).click();
    await page.getByLabel('Message',{exact:true}).fill('Create Browser renovation, update Original shelf, and add its preparation prerequisite.');
    await page.getByRole('button',{name:'Send',exact:true}).click();
    const review=page.locator('.ai-changes');await review.getByText('New project: Browser renovation',{exact:true}).waitFor();
    await review.getByText('Title: Original shelf → Updated shelf',{exact:true}).waitFor();
    await review.getByText('Schedule: No one · unscheduled → '+date+' · Everyone',{exact:true}).waitFor();
    snapshot=await (await page.request.get(`${origin}/api/mobile/backlog`)).json();
    assert.equal(snapshot.data.tasks.find(t=>t.id===taskId).title,'Original shelf');
    const chat=await (await page.request.get(`${origin}/api/mobile/chat`)).json();
    const proposal=chat.data.messages.find(m=>m.status==='pending');assert(proposal);
    const oldClient=await api('chat','accept',{id:String(proposal.proposal_id)});assert.equal(oldClient.status(),400);assert.match((await oldClient.json()).error,/update the Android app/);
    await page.setViewportSize({width:375,height:812});
    assert(await review.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'Review fits narrow viewport');
    assert((await api('backlog','edit',{id:String(taskId),title:'Renamed by peer'})).ok());
    await page.getByRole('button',{name:'Accept changes',exact:true}).click();
    await review.getByText('Title: Renamed by peer → Updated shelf',{exact:true}).waitFor({timeout:5000});
    snapshot=await (await page.request.get(`${origin}/api/mobile/backlog`)).json();
    assert.equal(snapshot.data.tasks.find(t=>t.id===taskId).title,'Renamed by peer');
    assert(!snapshot.data.projects.some(p=>p.name==='Browser renovation'));
    await page.getByRole('button',{name:'Accept changes',exact:true}).click();
    await page.getByText('accepted',{exact:true}).waitFor();
    snapshot=await (await page.request.get(`${origin}/api/mobile/backlog`)).json();
    const task=snapshot.data.tasks.find(t=>t.id===taskId),project=snapshot.data.projects.find(p=>p.name==='Browser renovation');
    assert(project);assert.equal(task.title,'Updated shelf');assert.equal(task.details,'Reviewed notes');assert.deepEqual(task.project_ids,[project.id]);assert.equal(task.start_date,date);assert.equal(task.assignee_id,null);assert.equal(task.remaining_effort_minutes,90);assert.equal(task.lead_time_days,2);assert.equal(task.duration_bucket,'1h');assert.equal(task.due_at,date);
    assert(snapshot.data.tasks.some(t=>t.title==='Browser preparation'));assert.deepEqual(errors,[]);
    console.log('PASS: real streamed proposal, before/after review, narrow layout, old-client protection, accepted project/task edits, no browser errors');
  }finally{await browser.close();await new Promise(resolve=>mock.close(resolve));}
})().catch(error=>{console.error(error);process.exitCode=1;});
