import { acceptInvitation, removeMembership } from './membership.mjs';
import {test,expect} from '@playwright/test';
import {readFile} from 'node:fs/promises';
import {startRedis} from './redis-server.mjs';
import {startApp,stop} from './runtime-app.mjs';
import {scenario} from './gitlab-delivery-case.mjs';
import {randomUUID} from 'node:crypto';

const user=()=>({account:'task'+randomUUID().slice(0,8),password:'member-password'});
async function post(client,url,data) {
  const response=await client.post(url,{data});
  expect(response.status(),await response.text()).toBe(200);
  return response.json();
}
test('成员明确创建共享交付任务，个人问答保持私有',async({page,request})=>{
  const creator=user(),guest=user();
  await post(request,'/api/accounts',creator);
  await post(page.request,'/api/accounts',guest);
  const project=await post(request,'/api/projects',{name:'交付核对'});
  const root='/api/projects/'+project.id;
  await post(request,root+'/members',{account:guest.account});
  await acceptInvitation(page.request, root);
  await post(request,root+'/repository',{repository:'team/pay'});
  await post(request,root+'/connection',{token:'task-'+randomUUID()});
  const task=await post(request,root+'/tasks',{issue:51,mr:1,environment:'production'});
  expect(task.owner).toBe(creator.account);
  await page.goto('/projects.html?project='+project.id);
  await expect(page.getByRole('button',{name:'查看交付任务'})).toBeVisible();
  await page.getByRole('button',{name:'查看交付任务'}).click();
  await expect(page.locator('#taskReport')).toContainText('进行中');
  await expect(page.getByRole('button',{name:'取消交付任务'})).toHaveCount(0);
  expect(await page.locator('#taskReport').innerText()).not.toContain('支付失败');
  expect(await (await page.request.get(root+'/conversations')).json()).toEqual([]);
});

async function fixture(page,kind){
  const creator=user(), repo='delivery/'+kind+'-'+randomUUID().replaceAll('-','');
  await post(page.request,'/api/accounts',creator);
  const project=await post(page.request,'/api/projects',{name:'发布核对'});
  const root='/api/projects/'+project.id;
  await post(page.request,root+'/repository',{repository:repo});
  await post(page.request,root+'/connection',{token:'full-'+repo});
  const stage=async (name,corrects='')=>{
    expect((await page.request.post('http://127.0.0.1:18173/delivery-stage',{params:{repo,stage:name,corrects}})).ok()).toBeTruthy();
  };
  const create=client=>post(client,root+'/tasks',{issue:17,mr:8,environment:'production'});
  const open=async()=>{await page.goto('/projects.html?project='+project.id);await page.getByRole('button',{name:'查看交付任务'}).click();};
  return {creator,repo,root,create,stage,open,project};
}
function confirmation(task) {
  const {revision,sha}=task.snapshots.at(-1);
  return {responsibilityVersion:task.responsibilityVersion,revision,sha};
}
test('创建、刷新与预取都不记录阅读，负责人显式阅读后另行确认一次',async({page})=>{
  const f=await fixture(page,'explicit'),api=page.request;
  await f.stage('passed');
  const task=await f.create(api),url=f.root+'/tasks/'+task.id;
  const {revision,sha}=task.snapshots.at(-1);
  const legacy=await api.post(url+'/complete',{data:{revision,sha}});
  expect(legacy.status()).toBe(409);
  expect(await legacy.text()).toContain('重新加载');
  expect(task).toMatchObject({read:false,canRead:true,canComplete:false,responsibilityVersion:0});
  const data=confirmation(task);
  for(const headers of [{},{Purpose:'prefetch'}]) {
    expect(await (await api.get(url,{headers})).json()).toEqual(task);
    expect((await api.post(url+'/complete',{data})).status()).toBe(409);
  }
  for(const invalid of [{revision,sha},{...data,revision:revision+1},{...data,sha:sha.slice(0,8)},{...data,versions:[]}])
    expect((await api.post(url+'/read',{data:invalid})).status()).toBe(409);
  expect((await api.post(url+'/complete',{data})).status()).toBe(409);
  const headers={Origin:'https://untrusted.invalid'};
  expect((await api.post(url+'/read',{data,headers})).status()).toBe(403);
  const invalidNumbers=[{...data,revision:revision+0.5},{...data,responsibilityVersion:0.9}];
  for(const payload of invalidNumbers)
    expect((await api.post(url+'/read',{data:payload})).status()).toBe(400);
  const read=await post(api,url+'/read',data);
  expect((await api.post(url+'/complete',{data,headers})).status()).toBe(403);
  for(const payload of invalidNumbers)
    expect((await api.post(url+'/complete',{data:payload})).status()).toBe(400);
  expect(read).toMatchObject({read:true,canRead:false,canComplete:true,completed:false,history:task.history,snapshots:task.snapshots});
  expect(await (await api.get(url)).json()).toEqual(read);
  const results=await Promise.all([1,2].map(()=>api.post(url+'/complete',{data})));
  expect(results.map(r=>r.status()).sort()).toEqual([200,409]);
  expect((await (await api.get(url)).json()).history.map(e=>e.action)).toEqual(['创建','完成']);
});
test('转交再转回或移除再加入都不能复用原任期的阅读或确认请求',async({page,request})=>{
  const f=await fixture(page,'read-again'),api=page.request,guest=user();
  await post(request,'/api/accounts',guest);
  const invite=async()=>{
    await post(api,f.root+'/members',{account:guest.account});
    await acceptInvitation(request, f.root);
  };
  await invite();
  await post(request,f.root+'/connection',{token:'full-'+guest.account});
  await f.stage('passed');
  const created=await f.create(request),url=f.root+'/tasks/'+created.id;
  let data=confirmation(created);
  expect((await api.post(url+'/read',{data})).status()).toBe(403);
  expect((await post(request,url+'/read',data)).canComplete).toBe(true);
  await post(api,url+'/transfer',{account:f.creator.account});
  expect((await request.post(url+'/read',{data})).status()).toBe(403);
  await post(api,url+'/transfer',{account:guest.account});
  async function requireFreshRead(sameReport) {
    const current=await (await request.get(url)).json();
    expect(current).toMatchObject({read:false,canRead:true,canComplete:false});
    expect(current.responsibilityVersion).toBeGreaterThan(data.responsibilityVersion);
    const fresh=confirmation(current);
    if(sameReport) expect(fresh.revision).toBe(data.revision);
    data={...fresh,responsibilityVersion:data.responsibilityVersion};
    expect((await request.post(url+'/read',{data})).status()).toBe(409);
    expect((await request.post(url+'/complete',{data:fresh})).status()).toBe(409);
    expect((await post(request,url+'/read',fresh)).canComplete).toBe(true);
    expect((await request.post(url+'/complete',{data})).status()).toBe(409);
    data=fresh;
  }
  await requireFreshRead(true);
  expect((await removeMembership(api, f.root, guest.account)).ok()).toBe(true);
  for(const action of ['read','complete']) expect((await request.post(url+'/'+action,{data})).status()).toBe(404);
  await invite();
  await post(request,f.root+'/connection',{token:'full-'+guest.account});
  await requireFreshRead();
  expect((await post(request,url+'/complete',data)).history.map(e=>e.action)).toEqual(['创建','转交','转交','完成']);
});
test('旧页查看和返回不记已读，手动阅读与二次确认分开',async({page})=>{
  const f=await fixture(page,'read-ui'),api=page.request;
  await f.stage('passed');
  const created=await f.create(api),url=f.root+'/tasks/'+created.id;
  await f.open();
  const read=page.getByRole('button',{name:'我已阅读最新完整报告'});
  const complete=page.getByRole('button',{name:'完成交付任务'});
  await expect(read).toBeVisible();
  await expect(complete).toBeDisabled();
  await page.reload();
  await page.getByRole('button',{name:'查看交付任务'}).click();
  await expect(read).toBeVisible();
  expect((await (await api.get(url)).json()).read).toBe(false);
  await read.click();
  await expect(complete).toBeEnabled();
  await complete.click();
  const dialog=page.getByRole('dialog',{name:'确认完成交付'});
  await expect(dialog).toContainText(created.snapshots[0].sha);
  await expect(dialog).toContainText('需求 #17');
  await dialog.getByRole('button',{name:'返回报告'}).click();
  expect((await (await api.get(url)).json()).completed).toBe(false);
  await complete.click();
  await dialog.getByRole('button',{name:'确认完成',exact:true}).click();
  await expect(page.locator('#taskReport h3')).toContainText('已完成');
});
test('只有现任负责人或项目创建者可填写原因取消进行中任务，取消冻结清单和报告',async({page,request})=>{
  test.setTimeout(60000);
  const f=await fixture(page,'cancel'),api=page.request, guest=user(),tasks=f.root+'/tasks';
  await post(request,'/api/accounts',guest);
  await post(api,f.root+'/members',{account:guest.account});
  await acceptInvitation(request, f.root);
  const draft=await post(api,tasks+'/drafts',{issue:17,mr:8,environment:'production'});
  const url=tasks+'/'+draft.id, reason='核对范围选错';
  const cancel=(client,reason)=>client.post(url+'/cancel',{data:{reason}});
  expect((await cancel(api,reason)).status()).toBe(409);
  const original=await post(api,url+'/start',{version:draft.draftVersion});
  expect((await cancel(request,reason)).status()).toBe(403);
  expect((await cancel(api,'  \n')).status()).toBe(400);
  expect((await cancel(api,'\u00a0')).status()).toBe(400);
  const response=await cancel(api,' '+reason+' ');
  expect(response.status()).toBe(200);
  expect(response.headers()['x-delivery-run']).toBeTruthy();
  const cancelled=await response.json();
  expect(cancelled).toMatchObject({status:'CANCELLED',completed:false,canComplete:false,canTransfer:false,
    canCancel:false,target:original.target,snapshots:original.snapshots});
  expect(cancelled.history.slice(0,-1)).toEqual(original.history);
  expect(cancelled.history.at(-1)).toMatchObject({action:'取消',actor:f.creator.account,reason});
  for(const action of ['start','read','complete','cancel','transfer']) {
    const result=await api.post(url+'/'+action,{data:{version:1,account:guest.account,reason:'改写'}});
    expect(result.status()).toBe(409);
  }
  for(const stage of ['passed','new']) {
    await f.stage(stage);
    expect(await (await api.get(url)).json()).toEqual(cancelled);
  }
  expect(await (await api.get(tasks)).json()).toMatchObject([{status:'CANCELLED',completed:false}]);
  const answer=await post(api,f.root+'/questions',{question:'上线了吗？',scope:{mr:8}});
  expect(answer.answer).not.toContain('负责人已同意上线');
});
test('GitLab 故障时取消仍生效，恢复后可重开取消前的问答与依据',async({page})=>{
  const f=await fixture(page,'cancel-offline'),api=page.request;
  const task=await f.create(api),url=f.root+'/tasks/'+task.id;
  const chat=await post(api,f.root+'/questions',{question:'上线了吗？',scope:{mr:8}});
  expect(chat.deliverySources.length).toBeGreaterThan(0);
  const fault='http://127.0.0.1:18173/offline?token=full-'+f.repo;
  await api.put(fault);
  try {
    const cancelled=await post(api,url+'/cancel',{reason:'需求已撤销'});
    expect(cancelled).toMatchObject({status:'CANCELLED',target:null,snapshots:[]});
    expect(cancelled.history.at(-1).reason).toBe('需求已撤销');
  } finally {await api.delete(fault);}
  const reopened=await (await api.get(f.root+'/conversations/'+chat.id)).json();
  expect(reopened.answer).toContain('已取消');
  expect(reopened.deliverySources).toEqual(chat.deliverySources);
});
test('网页负责人和项目创建者都可取消，普通成员只读，历史与待办分开',async({page,request,browser,baseURL})=>{
  test.setTimeout(60000);
  const f=await fixture(page,'cancel-ui'),admin=page.request,maker=await browser.newPage({baseURL});
  try {
    for(const client of [request,maker.request]) {
      const member=user();
      await post(client,'/api/accounts',member);
      await post(admin,f.root+'/members',{account:member.account});
      await acceptInvitation(client, f.root);
    }
    await post(maker.request,f.root+'/connection',{token:'full-'+randomUUID()});
    for(const view of [maker,page]) {
      const task=await f.create(maker.request),url=f.root+'/tasks/'+task.id;
      await view.goto('/projects.html?project='+f.project.id);
      await view.getByRole('list',{name:'待办'}).getByRole('button',{name:'查看交付任务'}).click({timeout:5000});
      const panel=view.locator('#taskReport');
      const reason=panel.getByLabel('取消原因'),cancel=panel.getByRole('button',{name:'取消交付任务'});
      await reason.fill('   ');
      await expect(cancel).toBeDisabled();
      await reason.fill('需求废弃');
      await cancel.click();
      await expect(panel.locator('h3')).toContainText('已取消');
      await expect(panel).toContainText('需求废弃');
      await expect(panel.getByRole('button',{name:/取消交付任务|重新核对|完成交付任务|转交任务/})).toHaveCount(0);
      await view.reload();
      await expect(view.getByRole('list',{name:'历史任务'})).toContainText('已取消');
      await expect(view.getByRole('list',{name:'待办'}).getByRole('button')).toHaveCount(0);
      const hidden=await (await request.get(url)).json();
      expect(hidden).toMatchObject({status:'CANCELLED',canCancel:false,snapshots:[],target:null});
      expect(hidden.history.at(-1).actor).toBe(view===maker?task.owner:f.creator.account);
    }
  } finally {await maker.close();}
});
test('完成与取消并发只保留一个最终状态，列表和详情一致',async({page})=>{
  const f=await fixture(page,'cancel-race'),api=page.request;
  await f.stage('passed');
  const task=await f.create(api),url=f.root+'/tasks/'+task.id;
  const data=confirmation(task);
  expect((await post(api,url+'/read',data)).canComplete).toBe(true);
  const responses=await Promise.all([
    api.post(url+'/complete',{data}),
    api.post(url+'/cancel',{data:{reason:'临时撤销'}})
  ]);
  expect(responses.map(r=>r.status()).sort()).toEqual([200,409]);
  const status=responses[0].ok()?'COMPLETED':'CANCELLED';
  const detail=await (await api.get(url)).json();
  expect(detail).toMatchObject({status,completed:status==='COMPLETED',canComplete:false,canCancel:false});
  expect(detail.history.map(e=>e.action)).toEqual(['创建',status==='COMPLETED'?'完成':'取消']);
  expect(await (await api.get(f.root+'/tasks')).json()).toMatchObject([{status,completed:detail.completed}]);
  expect((await api.post(url+'/cancel',{data:{reason:'再次取消'}})).status()).toBe(409);
  await f.open();
  await expect(page.locator('#taskReport h3')).toContainText(status==='COMPLETED'?'已完成':'已取消');
});
test('草稿可重开修改，旧页面和重复确认不能改动已锁定的核对范围',async({page,request})=>{
  test.setTimeout(60000);
  const f=await fixture(page,'draft'),api=page.request;
  const guest=user();
  await post(request,'/api/accounts',guest);
  await post(api,f.root+'/members',{account:guest.account});
  await acceptInvitation(request, f.root);
  await page.goto('/projects.html?project='+f.project.id);
  await page.getByLabel('交付票据').fill('17');
  await page.getByRole('button',{name:'新建任务草稿'}).click({timeout:4000});
  await expect(page.locator('#taskReport')).toContainText('草稿');
  const [draft]=await (await api.get(f.root+'/tasks')).json(), url=f.root+'/tasks/'+draft.id;
  const get=async()=> (await api.get(url)).json();
  expect(await get()).toMatchObject({status:'DRAFT',draftVersion:1,snapshots:[],target:{issue:17}});
  expect((await request.post(url+'/start',{data:{version:1}})).status()).toBe(403);
  expect((await api.post(url+'/read',{data:{}})).status()).toBe(409);
  expect((await api.post(url+'/complete',{data:{}})).status()).toBe(409);
  expect((await api.post(url+'/start',{data:{version:1}})).status()).toBe(409);
  await f.open();
  const panel=page.locator('#taskReport');
  await panel.getByLabel('代码 MR').fill('8');
  await panel.getByLabel('目标环境').fill('production');
  await panel.getByRole('button',{name:'保存草稿'}).click();
  await expect.poll(async()=>(await get()).draftVersion).toBe(2);
  expect(await get()).toMatchObject({snapshots:[],target:{mr:8,environment:'production'}});
  expect((await request.get(url).then(r=>r.json())).target).toBeNull();
  expect((await api.post(url+'/start',{data:{version:1}})).status()).toBe(409);
  const hide='http://127.0.0.1:18173/hide-mr?token=full-'+f.repo;
  await api.post(hide);
  await f.open();
  await expect(panel.getByLabel('代码 MR')).toHaveValue('');
  await expect(panel.getByRole('button',{name:'确认并开始核对'})).toBeDisabled();
  await api.delete(hide);
  await f.open();
  await f.stage('passed');
  await panel.getByRole('button',{name:'确认并开始核对'}).click();
  await expect(panel).toContainText('进行中',{timeout:15000});
  const active=await get();
  expect(active).toMatchObject({status:'IN_PROGRESS',target:{issue:17,mr:8},canRead:true,read:false,canComplete:false});
  const edit=()=>api.put(url+'/draft',{data:{version:2,mr:0,environment:'sandbox'}});
  const start=()=>api.post(url+'/start',{data:{version:2}});
  expect((await edit()).status()).toBe(409);
  expect((await start()).status()).toBe(409);
  const data=confirmation(active);
  expect((await api.post(url+'/complete',{data})).status()).toBe(409);
  expect((await post(api,url+'/read',data)).canComplete).toBe(true);
  expect((await post(api,url+'/complete',data)).status).toBe('COMPLETED');
  expect((await edit()).status()).toBe(409);
  expect((await start()).status()).toBe(409);
  expect((await get()).target).toEqual(active.target);
});
test('并发开始只有一次成功，锁定清单仍可补测和跟踪新提交',async({page})=>{
  const f=await fixture(page,'reviewed-draft'),api=page.request;
  const draft=await post(api,f.root+'/tasks/drafts',{issue:17,mr:8,environment:'production'});
  const url=f.root+'/tasks/'+draft.id;
  const start=()=>api.post(url+'/start',{data:{version:draft.draftVersion}});
  const responses=await Promise.all([start(),start()]);
  expect(responses.map(r=>r.status()).sort()).toEqual([200,409]);
  const active=await responses.find(r=>r.ok()).json();
  expect(active.snapshots.at(-1).items[0].test).toBe('待测试');
  await f.stage('passed');
  const checked=await (await api.get(url)).json();
  expect((await post(api,url+'/read',confirmation(checked))).canComplete).toBe(true);
  await f.stage('new');
  const updated=await (await api.get(url)).json();
  expect(updated.target).toEqual(active.target);
  expect(updated.snapshots.at(-1).sha).toBe('d'.repeat(40));
  expect(updated.history.filter(e=>e.action==='开始核对')).toHaveLength(1);
});
test('各项独立移交，未批准和依赖未决不阻塞代码核对',async({page})=>{
  const f=await fixture(page,'mixed');
  const t=await f.create(page.request);
  const rows=t.snapshots.at(-1).items;
  expect(rows.map(r=>[r.approval,r.implementation])).toEqual([['已获批','符合'],['等待批准','无法确定'],['等待依赖项获批','无法确定']]);
  expect(rows[0].test).toBe('待测试');
  expect(rows[0].evidence.some(e=>e.url.includes('blob/'+ 'c'.repeat(40)+'/payments/Retry.java'))).toBeTruthy();
  await f.open();await expect(page.locator('#taskReport')).toContainText('等待依赖项获批');
});
test('版本、环境、重跑报告与上线决定分开核对',async({page})=>{
  const f=await fixture(page,'reports');
  const t=await f.create(page.request),url=f.root+'/tasks/'+t.id;
  expect(t.snapshots.at(-1).release[0].quote).toContain('先上线');
  expect(t.snapshots.at(-1).deployment).toEqual([]);
  expect(t.snapshots.at(-1).items[0].test).toBe('待测试');
  await f.stage('failed');
  await f.open();
  await expect(page.locator('#taskReport details[open]')).toContainText('修复并复测');
  await expect(page.locator('#taskReport details[open]')).toContainText('已上线');
  const answer=await post(page.request,f.root+'/questions',{question:'上线了吗？',scope:{mr:8,issue:17}});
  expect(answer.answer).toContain('已上线');
  expect(answer.answer).toContain('修复并复测');
  expect(answer.deliverySources.some(s=>s.url.includes('deployments/3'))).toBeTruthy();
  await f.stage('conflict');
  const conflict=await (await page.request.get(url)).json(),row=conflict.snapshots.at(-1).items[0];
  expect(row.test).toBe('结果矛盾');
  expect(row.evidence.filter(e=>e.url.includes('/jobs/')).map(e=>e.url)).toEqual([expect.stringContaining('/81/'),expect.stringContaining('/82/')]);
  expect((await page.request.post(url+'/complete',{data:{}})).status()).toBe(409);
  await page.getByRole('button',{name:'重新核对'}).click();
  await expect(page.locator('#taskReport details[open]')).toContainText('结果矛盾');
  await f.stage('explained',row.evidence.find(e=>e.url.includes('/81/')).digest);
  const explained=await (await page.request.get(url)).json();
  expect((await post(page.request,url+'/read',confirmation(explained))).canComplete).toBe(true);
  expect(explained.snapshots.at(-1).items[0].evidence.some(e=>e.url.endsWith('delivery-trace.json'))).toBeTruthy();
  await f.stage('new');
  const updated=await (await page.request.get(url)).json();
  expect(updated.snapshots.at(-1).items[0].test).toBe('待测试');
  expect(updated.snapshots.some(s=>s.items[0].test==='结果矛盾')).toBeTruthy();
});
test('离任后转交，接手人按本人可读报告完成人工核验',async({page,browser,baseURL})=>{
  test.setTimeout(90000);
  const f=await fixture(page,'transfer'),maker=await browser.newContext({baseURL}),heir=await browser.newContext({baseURL});
  try {
    const accounts=[];
    for(const ctx of [maker,heir]){
      const identity=user();accounts.push(identity.account);
      await post(ctx.request,'/api/accounts',identity);
      await post(page.request,f.root+'/members',{account:identity.account});await acceptInvitation(ctx.request, f.root);
      await post(ctx.request,f.root+'/connection',{token:(ctx===heir?'limited':'full')+identity.account});
    }
    await f.stage('manual');
    const t=await f.create(maker.request),url=f.root+'/tasks/'+t.id;
    expect((await post(maker.request,url+'/read',confirmation(t))).canComplete).toBe(true);
    expect((await heir.request.post(url+'/complete',{data:{}})).status()).toBe(403);
    expect((await maker.request.post(url+'/transfer',{data:{account:accounts[1]}})).status()).toBe(403);
    expect((await removeMembership(page.request, f.root, accounts[0])).ok()).toBeTruthy();
    await f.open();await page.getByLabel('接手成员').selectOption(accounts[1]);await page.getByRole('button',{name:'转交任务'}).click();
    await expect(page.locator('#taskReport h3')).toContainText(accounts[1]);
    const guest=await heir.newPage();await guest.goto('/projects.html?project='+f.project.id);
    await guest.getByRole('button',{name:'查看交付任务'}).click();
    await expect(guest.locator('#taskReport details[open]')).toContainText('待测试');
    const redacted=await (await heir.request.get(url)).json();
    expect(JSON.stringify(redacted)).not.toContain('/issues/24');
    expect(redacted.canComplete).toBeFalsy();
    expect((await heir.request.post(url+'/complete',{data:{}})).status()).toBe(409);
    await f.stage('alternative');await guest.getByRole('button',{name:'重新核对'}).click();
    await expect(guest.locator('#taskReport details[open]')).toContainText('通过');
    await guest.getByRole('button',{name:'我已阅读最新完整报告'}).click();
    await guest.getByRole('button',{name:'完成交付任务'}).click();
    await guest.getByRole('button',{name:'确认完成',exact:true}).click();
    await expect(guest.locator('#taskReport h3')).toContainText('已完成');
    await f.stage('passed');
    const released=await post(heir.request,f.root+'/questions',{question:'上线了吗？',scope:{branch:'release',mr:8}});
    expect(released.answer).toContain('已上线');
    await f.stage('new');
    const frozen=await (await heir.request.get(url)).json();
    expect(frozen.versionStatus).toBe('当前版本待核对');
    expect(frozen.snapshots.at(-1).sha).toBe('c'.repeat(40));
    expect(frozen.history.map(e=>e.actor)).toEqual([accounts[0],f.creator.account,accounts[1]]);
    expect((await f.create(heir.request)).snapshots[0].items[0].test).toBe('待测试');
  } finally {await maker.close();await heir.close();}
});

test('网页指定代码版本并查看部分实现，提交号在刷新后保留',async({page})=>{
  const f=await fixture(page,'partial');
  await f.stage('new');
  await page.goto('/projects.html?project='+f.project.id);
  await page.getByLabel('交付票据').fill('17');await page.getByLabel('代码 MR').fill('8');
  await page.getByLabel('目标提交').fill('c'.repeat(40));await page.getByLabel('目标环境').fill('production');
  await page.getByRole('button',{name:'新建任务草稿'}).click();
  await page.getByRole('button',{name:'确认并开始核对'}).click();
  const current=page.locator('#taskReport details[open]');
  await expect(current.locator('summary')).toContainText('c'.repeat(40));
  await expect(current.locator('article').filter({hasText:'退款最多'})).toContainText('缺口');
  await expect(current.locator('article').filter({hasText:'写入审计记录'})).toContainText('无法确定');
  await page.getByLabel('你的问题').fill('上线了吗？');await page.getByRole('button',{name:'发送问题'}).click();
  await expect(page.locator('#conversation')).toContainText('实际部署待确认');
  await expect(page.locator('#conversation')).toContainText('负责人已同意上线');
});

test('一次交付核对的 API 和网页都显示维护者可检索的运行标识',async({page})=>{
  const f=await fixture(page,'trace');
  const response=await page.request.post(f.root+'/tasks',{data:{issue:17,mr:8,environment:'production'}});
  expect(response.status()).toBe(200);
  expect(response.headers()['x-delivery-run']).toMatch(/^[a-f0-9-]{36}$/);
  const task=await response.json();
  const detail=page.waitForResponse(r=>r.url().endsWith('/tasks/'+task.id));
  await f.open();
  await expect(page.locator('#taskReport')).toContainText((await detail).headers()['x-delivery-run']);
});

test('工具超时与排队告警对应网页结果，恢复请求保留模型重试及用量',async({browser},info)=>{
  test.setTimeout(60000);
  const log=info.outputPath('delivery.log');
  const baseURL='http://127.0.0.1:18177';
  const app=startApp(18177,18174,{LOGGING_FILE_NAME:log,DELIVERY_MODEL_LIMIT:'1000',
    DELIVERY_TASK_CONCURRENCY:'1',DELIVERY_TASK_QUEUE_WAIT_MS:'100',DELIVERY_GITLAB_TIMEOUT_MS:'1800'});
  const member=await browser.newContext({baseURL});
  const page=await member.newPage(), client=page.request;
  const token='private-'+randomUUID();
  const hold='http://127.0.0.1:18173/hold-task-tool?token='+token;
  try {
    await expect.poll(async()=>(await client.get('/projects.html').catch(()=>null))?.status(),{timeout:20000}).toBe(200);
    const creator=user();
    await post(client,'/api/accounts',creator);
    const {id}=await post(client,'/api/projects',{name:'故障演练'}),root='/api/projects/'+id;
    await post(client,root+'/repository',{repository:'delivery/tracefault-'+randomUUID()});
    await post(client,root+'/connection',{token});
    const secretQuestion='private-chat-'+randomUUID();
    await post(client,root+'/questions',{question:secretQuestion});
    await client.put('http://127.0.0.1:18082/retry-delivery/'+encodeURIComponent(scenario+'仅供故障演练。'));
    const created=await client.post(root+'/tasks',{data:{issue:17,mr:8,environment:'production'}});
    expect(created.status()).toBe(200);
    const url=root+'/tasks/'+(await created.json()).id;
    const rows=async run=>(await readFile(log,'utf8')).split('\n').filter(l=>l.includes('delivery_run='+run)).join('\n');
    const trace=await rows(created.headers()['x-delivery-run']);
    for(const step of ['retrieve-approvals','gitlab-issue','python-worker','implementation','acceptance','create'])
      expect(trace).toContain('step='+step+' outcome=ok');
    expect(trace).toContain('step=implementation outcome=start');
    expect(trace).toContain('step=model outcome=start ms=0 attempt=2');
    expect(trace).toMatch(/step=model outcome=retry ms=\d+ attempt=1/);
    expect(trace).toMatch(/step=model outcome=ok ms=\d+ attempt=2 tokens=37/);
    await page.goto('/projects.html?project='+id);
    await client.put(hold);
    const stalled=client.get(url);
    await expect.poll(async()=>(await (await client.get(hold)).json()).reading).toBe(true);
    const question=await client.post(root+'/questions',{data:{question:'上线了吗？'}});
    expect(question.status()).toBe(429);
    expect(await rows(question.headers()['x-delivery-run'])).toContain('step=queue outcome=busy');
    const rejected=page.waitForResponse(r=>r.url().endsWith(url));
    await page.getByRole('button',{name:'查看交付任务'}).click();
    const busy=await rejected;
    expect(busy.status()).toBe(429);
    await expect(page.locator('#error')).toContainText('队列积压');
    await expect(page.locator('#error')).toContainText(busy.headers()['x-delivery-run']);
    expect(await rows(busy.headers()['x-delivery-run'])).toContain('step=queue outcome=busy');
    const timeout=await stalled;
    expect(timeout.status()).toBe(504);
    expect(await rows(timeout.headers()['x-delivery-run'])).toContain('step=gitlab-issue outcome=timeout');
    await page.getByRole('button',{name:'重新核对'}).click();
    await expect(page.locator('#error')).toContainText('取材超时');
    const blocked=await client.post(url+'/complete',{data:{}});
    expect(blocked.status()).toBe(504);
    expect(await rows(blocked.headers()['x-delivery-run'])).toContain('step=gitlab-mr outcome=timeout');
    await client.delete(hold);
    await page.getByRole('button',{name:'重新核对'}).click();
    await expect(page.locator('#taskReport')).toContainText('补测');
    const logs=await readFile(log,'utf8');
    for(const secret of [token,scenario,'return retries < 5;',secretQuestion,creator.password]) expect(logs).not.toContain(secret);
  } finally {await client.delete(hold).catch(()=>{});await member.close();await stop(app);}
});

test('验收同时核对要求正文、章节环境和任务目标',async({page})=>{
  for(const [kind,environment] of [['wrongheading','production'],['environment','sandbox']]){
    const f=await fixture(page,kind);
    if(environment==='production') await f.stage('passed');
    const task=await post(page.request,f.root+'/tasks',{issue:17,mr:8,environment});
    const {items}=task.snapshots.at(-1);
    expect(items[0].approval).not.toBe('已获批');
    expect(items[0].test).not.toBe('通过');
    expect(task.canComplete).toBe(false);
    const data=confirmation(task),url=f.root+'/tasks/'+task.id;
    expect((await post(page.request,url+'/read',data)).canComplete).toBe(false);
    expect((await page.request.post(url+'/complete',{data})).status()).toBe(409);
  }
});
async function rejectChangedHead(page,action){
  const f=await fixture(page,'reviewed'),api=page.request;
  await f.stage('passed');
  const task=await f.create(api),url=f.root+'/tasks/'+task.id,data=confirmation(task);
  if(action==='complete') await post(api,url+'/read',data);
  await f.stage('advance-during-review');
  expect((await api.post(url+'/'+action,{data})).status()).toBe(409);
  const current=await (await api.get(url)).json();
  expect(current).toMatchObject({completed:false,read:false,canComplete:false});
  expect(current.snapshots.at(-1).sha).toBe('d'.repeat(40));
}
test('单仓取证期间头提交变化拒绝旧 read',async({page})=>rejectChangedHead(page,'read'));
test('单仓取证期间头提交变化拒绝旧 complete',async({page})=>rejectChangedHead(page,'complete'));
test('完成只允许确认已阅快照，提交变化后必须重新确认',async({page})=>{
  const f=await fixture(page,'reviewed');
  await f.stage('passed');
  const task=await f.create(page.request), url=f.root+'/tasks/'+task.id;
  const data=confirmation(task);
  expect((await post(page.request,url+'/read',data)).canComplete).toBe(true);
  const finish=data=>page.request.post(url+'/complete',{data});
  const {revision,sha}=task.snapshots.at(-1);
  expect((await finish({})).status()).toBe(409);
  expect((await finish({...data,revision:revision+1})).status()).toBe(409);
  expect((await finish({...data,sha:sha.slice(0,8)})).status()).toBe(409);
  await f.stage('new');
  expect((await finish(data)).status()).toBe(409);
  const current=await (await page.request.get(url)).json();
  expect(current.completed).toBe(false);
  const latest=current.snapshots.at(-1);
  expect(latest.sha).not.toBe(sha);
  expect((await page.request.post(url+'/read',{data})).status()).toBe(409);
  expect((await finish(confirmation(current))).status()).toBe(409);
  await post(page.request,url+'/read',confirmation(current));
  expect((await finish(confirmation(current))).status()).toBe(200);
});
test('普通成员先查上线也能看到新增的矛盾结果，查询带运行标识',async({page,request})=>{
  const f=await fixture(page,'shared');
  const guest=user();
  await post(request,'/api/accounts',guest);
  await post(page.request,f.root+'/members',{account:guest.account});
  await acceptInvitation(request, f.root);
  await post(request,f.root+'/connection',{token:'full-'+randomUUID()});
  await f.stage('passed');
  const task=await f.create(page.request);
  await f.stage('failed');
  const response=await request.post(f.root+'/questions',{data:{question:'上线了吗？',scope:{mr:8}}});
  expect((await response.json()).answer).toContain('结果矛盾');
  expect(response.headers()['x-delivery-run']).toMatch(/^[a-f0-9-]{36}$/);
  const detail=await (await request.get(f.root+'/tasks/'+task.id)).json();
  expect(detail.snapshots.at(-1).items[0].test).toBe('结果矛盾');
});

test('额度等待超过工作进程的 45 秒超时后仍能完成交付调查',async({playwright},info)=>{
  test.setTimeout(95000);
  const redis=startRedis(18179),log=info.outputPath('quota.log');
  const app=startApp(18178,18179,{LOGGING_FILE_NAME:log,DELIVERY_MODEL_LIMIT:'1',
    DELIVERY_MODEL_WINDOW_MS:'51000',DELIVERY_JDBC_URL:'jdbc:h2:mem:quota;MODE=PostgreSQL;DB_CLOSE_DELAY=-1',
    DELIVERY_DB_USER:'',DELIVERY_DB_PASSWORD:''});
  const client=await playwright.request.newContext({baseURL:'http://127.0.0.1:18178',timeout:70000});
  try {
    await expect.poll(async()=>(await client.get('/projects.html').catch(()=>null))?.status(),{timeout:20000}).toBe(200);
    await post(client,'/api/accounts',user());
    const root='/api/projects/'+(await post(client,'/api/projects',{name:'慢窗口'})).id;
    await post(client,root+'/repository',{repository:'delivery/quota-'+randomUUID()});
    await post(client,root+'/connection',{token:'full-'+randomUUID()});
    const first=await post(client,root+'/questions',{question:'生产环境失败后重试几次？'});
    expect(first.run.calls).toBe(1);
    const task=await post(client,root+'/tasks',{issue:17,mr:8,environment:'production'});
    expect(task.snapshots.at(-1).items[0].implementation).toBe('符合');
    const wait=(await readFile(log,'utf8')).match(/step=model-quota outcome=waiting ms=(\d+)/);
    expect(Number(wait?.[1])).toBeGreaterThan(45000);
  } finally {await client.dispose();await stop(app);await stop(redis);}
});

test('复制各状态任务只带入可编辑范围，副本不影响原任务',async({page})=>{
  const f=await fixture(page,'copy'),api=page.request,tasks=f.root+'/tasks';
  const draft=await post(api,tasks+'/drafts',{issue:17,mr:8,environment:'production'});
  const url=tasks+'/'+draft.id;
  const copy=async original=>{
    const source=tasks+'/'+original.id;
    const duplicate=await post(api,source+'/copy',{});
    expect(duplicate.id).not.toBe(original.id);
    expect(duplicate).toMatchObject({status:'DRAFT',draftVersion:1,completed:false,canComplete:false,
      snapshots:[],target:original.target,mergeRequests:original.mergeRequests});
    expect(duplicate.history.map(e=>e.action)).toEqual(['创建草稿']);
    expect(await (await api.get(source)).json()).toEqual(original);
    return tasks+'/'+duplicate.id;
  };
  await copy(draft);
  const active=await post(api,url+'/start',{version:1});
  const second=await copy(active);
  const cancelled=await post(api,url+'/cancel',{reason:'遗漏数据库改动'});
  await copy(cancelled);
  await f.stage('passed');
  const other=await post(api,second+'/start',{version:1});
  await post(api,second+'/read',confirmation(other));
  const done=await post(api,second+'/complete',confirmation(other));
  await copy(done);
  await page.goto('/projects.html?project='+f.project.id);
  await page.locator('#taskHistory button').first().click();
  const panel=page.locator('#taskReport');
  await panel.getByRole('button',{name:'复制为新草稿'}).click();
  await expect(panel.locator('h3')).toContainText('草稿');
  await expect(panel.getByLabel('交付票据')).toBeEditable();
  await expect(panel).not.toContainText('遗漏数据库改动');
});

test('原负责人在任时也可转交，保留双方、操作者与清单，仅接手人能确认',async({page,request})=>{
  const f=await fixture(page,'active-transfer'), guest=user(), api=page.request;
  await post(request,'/api/accounts',guest);
  await post(api,f.root+'/members',{account:guest.account});
  await acceptInvitation(request, f.root);
  await post(request,f.root+'/connection',{token:'full-'+guest.account});
  await f.stage('passed');
  const created=await f.create(request),url=f.root+'/tasks/'+created.id;
  const transfer=account=>api.post(url+'/transfer',{data:{account}});
  expect((await transfer(user().account)).status()).toBe(400);
  const moved=await post(api,url+'/transfer',{account:f.creator.account});
  expect(moved.creator).toBe(guest.account);
  expect(moved.history.at(-1)).toMatchObject({from:guest.account,actor:f.creator.account,assignee:f.creator.account});
  expect(moved.mergeRequests).toEqual(created.mergeRequests);
  expect((await request.post(url+'/complete',{data:created.snapshots.at(-1)})).status()).toBe(403);
  const prior=created.snapshots.at(-1);
  for(const revision of [prior.revision,prior.revision+1])
    expect((await api.post(url+'/complete',{data:{responsibilityVersion:moved.responsibilityVersion,revision,sha:prior.sha}})).status()).toBe(409);
  const data=confirmation(await (await api.get(url)).json());
  await post(api,url+'/read',data);
  expect((await post(api,url+'/complete',data)).completed).toBe(true);
  expect((await transfer(guest.account)).status()).toBe(409);
});

test('重开上线问答时隐藏已断开的仓库名',async({page})=>{
  const f=await fixture(page,'release-history'),api=page.request;
  await f.create(api);
  const chat=await post(api,f.root+'/questions',{question:f.repo+' 上线了吗？',scope:{mr:8}});
  expect(chat.deliverySources.length).toBeGreaterThan(0);
  expect((await api.delete(f.root+'/connection')).ok()).toBe(true);
  const reopened=await (await api.get(f.root+'/conversations/'+chat.id)).json();
  expect(JSON.stringify(reopened)).not.toContain(f.repo);
  expect(reopened.deliverySources).toEqual([]);
});

test('旧页撤回过期邀请不会撤销成员当前任期的正式阅读',async({page,request})=>{
  test.setTimeout(60000);
  const f=await fixture(page,'read-invite'),api=page.request,guest=user();
  await post(request,'/api/accounts',guest);
  await post(api,f.root+'/members',{account:guest.account});
  await page.goto('/projects.html?project='+f.project.id);
  const remove=page.getByRole('button',{name:'移除 '+guest.account,exact:true});
  await expect(remove).toBeVisible();
  await acceptInvitation(request, f.root);
  await post(request,f.root+'/connection',{token:'full-'+guest.account});
  await f.stage('passed');
  const created=await f.create(request),url=f.root+'/tasks/'+created.id;
  expect((await post(request,url+'/read',confirmation(created))).canComplete).toBe(true);
  await remove.click();
  await expect(page.locator('#error')).toContainText('冲突');
  expect(await (await request.get(url)).json()).toMatchObject({
    owner:guest.account,responsibilityVersion:created.responsibilityVersion,read:true,canComplete:true
  });
});
