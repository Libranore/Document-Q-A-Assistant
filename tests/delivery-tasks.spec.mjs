import {test,expect} from '@playwright/test';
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
  await post(page.request,root+'/accept',{});
  await post(request,root+'/repository',{repository:'team/pay'});
  await post(request,root+'/connection',{token:'task-'+randomUUID()});
  const task=await post(request,root+'/tasks',{issue:51,mr:1,environment:'production'});
  expect(task.owner).toBe(creator.account);
  await page.goto('/projects.html?project='+project.id);
  await expect(page.getByRole('button',{name:'查看交付任务'})).toBeVisible();
  await page.getByRole('button',{name:'查看交付任务'}).click();
  await expect(page.locator('#taskReport')).toContainText('进行中');
  expect(await page.locator('#taskReport').innerText()).not.toContain('支付失败');
  expect(await (await page.request.get(root+'/conversations')).json()).toEqual([]);
});

async function fixture(page,kind){
  const creator=user(), repo='delivery/'+kind+'-'+randomUUID();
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
  expect(explained.canComplete).toBeTruthy();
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
      await post(page.request,f.root+'/members',{account:identity.account});await post(ctx.request,f.root+'/accept',{});
      await post(ctx.request,f.root+'/connection',{token:(ctx===heir?'limited':'full')+identity.account});
    }
    await f.stage('manual');
    const t=await f.create(maker.request),url=f.root+'/tasks/'+t.id;
    expect(t.canComplete).toBeTruthy();
    expect((await heir.request.post(url+'/complete',{data:{}})).status()).toBe(403);
    expect((await page.request.post(url+'/transfer',{data:{account:accounts[1]}})).status()).toBe(409);
    expect((await page.request.delete(f.root+'/members/'+accounts[0])).ok()).toBeTruthy();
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
    await guest.getByRole('button',{name:'完成交付任务'}).click();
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
  await page.getByRole('button',{name:'新建核对任务'}).click();
  const current=page.locator('#taskReport details[open]');
  await expect(current.locator('summary')).toContainText('c'.repeat(40));
  await expect(current.locator('article').filter({hasText:'退款最多'})).toContainText('缺口');
  await expect(current.locator('article').filter({hasText:'写入审计记录'})).toContainText('无法确定');
  await page.getByLabel('你的问题').fill('上线了吗？');await page.getByRole('button',{name:'发送问题'}).click();
  await expect(page.locator('#conversation')).toContainText('实际部署待确认');
  await expect(page.locator('#conversation')).toContainText('负责人已同意上线');
});
