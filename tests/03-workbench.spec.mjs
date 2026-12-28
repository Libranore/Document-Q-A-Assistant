import {test, expect} from '@playwright/test';
import {randomUUID} from 'node:crypto';

async function post(api,url,data={}) {
  const response = await api.post(url,{data});
  expect(response.status(),await response.text()).toBe(200);
  return response.json();
}
const login = api => post(api,'/api/accounts',{account:'summary-'+randomUUID(),password:'synthetic-only'});
async function fixture(api,user) {
  const identity=await login(api);
  const {id}=await post(api,'/api/projects',{name:'分仓交付'});
  const root='/api/projects/'+id;
  await post(api,'/api/gitlab/token',{token:'pat-'+user});
  await post(api,root+'/repositories',{repositoryIds:[32,31,21]});
  const draft=await post(api,root+'/tasks/drafts',{issueRepositoryId:32,issue:12,environment:'production',
    mergeRequests:[{repositoryId:31,mr:12},{repositoryId:21,mr:12}]});
  const url=root+'/tasks/'+draft.id;
  await post(api,url+'/start',{version:1});
  return {id,identity,root,url,summary:'/api/workbench/projects/'+id+'/tasks/'+draft.id+'/summary',taskId:draft.id};
}

const overview='/api/workbench/overview';
test('概览只统计已加入项目，待接受邀请不可读取，个人范围只返回本人职责',async({page,request})=>{
  expect((await request.get(overview)).status()).toBe(401);
  const {id,root,summary,taskId}=await fixture(page.request,955);
  const member=await login(request);
  await post(page.request,root+'/members',{account:member.account});
  const project=overview+'?project='+id;
  expect((await request.get(project)).status()).toBe(404);
  expect((await request.get(summary)).status()).toBe(404);
  expect((await (await request.get(overview)).json()).sections.tasks.count).toBe(0);
  await post(request,root+'/accept');
  expect((await (await request.get(overview)).json()).sections.tasks.count).toBe(0);
  for(const response of [await request.get(project),await page.request.get(overview)]) {
    expect(response.headers()['cache-control']).toContain('no-store');
    const {sections}=await response.json();
    expect(sections.tasks).toMatchObject({coverage:'complete',count:1,items:[{taskId,state:'IN_PROGRESS',projectId:id}]});
    expect(sections.evidence.coverage).toBe('unknown');
    expect(sections.evidence).not.toHaveProperty('count');
    expect(JSON.stringify(sections)).not.toContain('team/');
  }
  expect((await request.get(project,{headers:{'X-Session-Generation':'old'}})).status()).toBe(409);
});
const gitlab=process.env.SUMMARY_TEST_GITLAB ?? 'http://127.0.0.1:18173';
test('摘要只展示本人可独立核实的 MR，隐藏来源的变化不改变可见版本',async({page,request})=>{
  const {summary,root}=await fixture(page.request,956);
  const member=await login(request);
  await post(page.request,root+'/members',{account:member.account});
  await post(request,root+'/accept');
  const read=async api=>{
    const result=await api.get(summary);
    expect(result.status()).toBe(200);
    expect(result.headers()['cache-control']).toContain('no-store');
    return result.json();
  };
  const local=await read(request);
  expect(local.sections.tasks.items[0].state).toBe('IN_PROGRESS');
  expect(local.sections.evidence).toEqual({coverage:'unknown',items:[]});
  expect((await read(page.request)).sections.evidence.items).toHaveLength(2);
  await request.post(gitlab+'/source-state?user=957&repo=21&mode=revoke');
  await post(request,'/api/gitlab/token',{token:'pat-957'});
  await post(request,root+'/sync');
  const partial=await read(request);
  expect(partial.sections.evidence.items).toMatchObject([{repository:'team/frontend',mr:12}]);
  expect(JSON.stringify(partial)).not.toMatch(/team\/pay|联调|team\/docs/);
  await page.request.post(gitlab+'/source-state?user=956&repo=21&mode=update');
  await post(page.request,root+'/sync');
  expect((await read(request)).factsRevision).toBe(partial.factsRevision);
  // A successful resync with the same visible facts is not a revocation.
  await post(request,root+'/sync');
  expect((await read(request)).factsRevision).toBe(partial.factsRevision);
  await request.post(gitlab+'/source-state?user=957&repo=31&mode=revoke');
  expect((await read(request)).sections.evidence.items).toEqual([]);
});

test('个人概览进入项目查看摘要不产生阅读，换绑中的旧响应被丢弃',async({page},info)=>{
  const api=page.request;
  const {summary,url,root}=await fixture(api,958);
  const before=await (await api.get(url)).json();
  expect(before.read).toBe(false);
  const requests=[];
  page.on('request',req=>requests.push(new URL(req.url()).pathname));
  await page.goto('/workbench/');
  await page.getByRole('button',{name:'进入项目',exact:true}).click();
  const trigger=page.getByRole('button',{name:'查看摘要'});
  await trigger.hover();
  await trigger.press('Enter');
  const drawer=page.getByRole('dialog',{name:'任务摘要'});
  await expect(drawer).toContainText('team/frontend');
  await expect(drawer).toContainText('部署未知');
  await page.screenshot({path:info.outputPath('summary.png')});
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await page.goBack();
  await expect(page.getByRole('heading',{name:'工作概览'})).toBeVisible();
  expect(requests).not.toContain(url);
  const after=await (await api.get(url)).json();
  expect(after.read).toBe(false);
  expect(after.snapshots).toEqual(before.snapshots);
  expect(after.history).toEqual(before.history);

  const barrier=gitlab+'/hold-task-tool?token=pat-958';
  await api.put(barrier);
  const syncing=api.get(summary);
  try {
    await expect.poll(async()=> (await (await api.get(barrier)).json()).reading).toBe(true);
    await post(api,root+'/sync');
  } finally { await api.delete(barrier); }
  expect((await syncing).status()).toBe(200);

  await api.put(barrier);
  const reading=api.get(summary);
  try {
    await expect.poll(async()=> (await (await api.get(barrier)).json()).reading).toBe(true);
    expect((await api.delete('/api/gitlab')).ok()).toBe(true);
  } finally { await api.delete(barrier); }
  const stale=await reading;
  expect(stale.status()).toBe(409);
  expect(await stale.text()).not.toContain('team/');
});

for(const disconnect of [true,false]) test('另一设备'+(disconnect?'断开项目连接':'解绑')+'后，前台摘要自动移除旧来源',async({page,request})=>{
  const {identity,root}=await fixture(page.request,disconnect?960:961);
  await post(request,'/api/account-session',{account:identity.account,password:'synthetic-only'});
  await page.goto('/workbench/');
  await page.getByRole('button',{name:'查看摘要'}).click();
  await expect(page.getByText('team/frontend !12')).toBeVisible();
  expect((await request.delete(disconnect?root+'/connection':'/api/gitlab')).ok()).toBe(true);
  await expect(page.getByText('team/frontend !12')).toHaveCount(0);
});

test('仅用可见版本解释核对进度、阻塞，终态不引入后续提交',async({page})=>{
  const api=page.request;
  const {summary,url}=await fixture(api,959);
  const read=async()=>{
    const response=await api.get(summary);
    expect(response.status(),await response.text()).toBe(200);
    return (await response.json()).sections;
  };
  expect((await read()).evidence.coverage).toBe('pending');
  const update=gitlab+'/source-state?user=959&repo=31&mode=update';
  await api.post(update);
  try {
    const blocked=await read();
    expect(blocked.tasks.items[0].reason).toContain('冲突');
    expect(blocked.evidence.items.find(item=>item.repository==='team/frontend').sha).toBeTruthy();
    await post(api,url+'/cancel',{reason:'终止核对'});
    const frozen=await read();
    expect(frozen.tasks.items[0].state).toBe('CANCELLED');
    expect(frozen.evidence.items).toEqual([]);
    await api.delete(update);
    expect(await read()).toEqual(frozen);
  } finally { await api.delete(update); }
});

test('项目概览重邀后拒绝旧游标和旧访问版本，允许新游标',async({page,request})=>{
  test.setTimeout(90000);
  const owner=page.request;
  const {id,root,summary}=await fixture(owner,9911);
  const {account}=await login(request);
  const join=async()=>{
    await post(owner,root+'/members',{account});
    await post(request,root+'/accept');
  };
  await join();
  for(let i=0;i<50;i++) await post(owner,root+'/tasks/drafts',{issueRepositoryId:32,issue:12,environment:'test'});
  const project=overview+'?project='+id;
  const first=async()=> (await (await request.get(project)).json()).sections.tasks;
  const more=cursor=>request.get(project+'&cursor='+cursor);
  const access=async()=> (await (await request.get(summary+'/access')).json()).accessRevision;
  const before=await first(), previous=await access();
  expect(before.count).toBe(51);
  expect((await (await request.get(summary)).json()).accessRevision).toBe(previous);
  expect((await (await more(before.nextCursor)).json()).sections.tasks.items).toHaveLength(1);
  expect((await owner.delete(root+'/members/'+account)).ok()).toBe(true);
  expect((await more(before.nextCursor)).status()).toBe(404);
  await join();
  expect([400,409]).toContain((await more(before.nextCursor)).status());
  const current=await first();
  expect(current.nextCursor).not.toBe(before.nextCursor);
  expect((await (await more(current.nextCursor)).json()).sections.tasks.items).toHaveLength(1);
  const now=await access();
  expect(now).not.toBe(previous);
  expect((await (await request.get(summary)).json()).accessRevision).toBe(now);
});

test('摘要读取期间移除并重邀成员时丢弃在途响应',async({page,request})=>{
  const owner=page.request;
  const {root,summary}=await fixture(owner,9912);
  const {account}=await login(request);
  const join=async()=>{
    await post(owner,root+'/members',{account});
    await post(request,root+'/accept');
  };
  await join();
  await post(request,'/api/gitlab/token',{token:'pat-9913'});
  await post(request,root+'/sync');
  const barrier=gitlab+'/hold-task-tool?token=pat-9913';
  await request.put(barrier);
  const reading=request.get(summary);
  try {
    await expect.poll(async()=> (await (await request.get(barrier)).json()).reading).toBe(true);
    expect((await owner.delete(root+'/members/'+account)).ok()).toBe(true);
    await join();
  } finally { await request.delete(barrier); }
  const stale=await reading;
  expect(stale.status()).toBe(409);
  expect(await stale.text()).not.toMatch(/"sections"|"accessRevision"|team\//);
  expect((await request.get(summary)).status()).toBe(200);
});

test('分页游标不能跨项目或跨会话复用',async({page})=>{
  const api=page.request;
  await login(api);
  expect((await api.get(overview+'?cursor=other-session')).status()).toBe(400);
});

test('个人概览跨页撤权及同账号重邀使旧范围和游标失效',async({page,request})=>{
  test.setTimeout(90000);
  const api=page.request;
  const {root,identity}=await fixture(api,9901);
  await login(request);
  const b='/api/projects/'+(await post(request,'/api/projects',{name:'额外项目'})).id;
  const join=async()=>{
    await post(request,b+'/members',{account:identity.account});
    await post(api,b+'/accept');
  };
  await join();
  const leave=async()=>expect((await request.delete(b+'/members/'+identity.account)).ok()).toBe(true);
  await post(request,'/api/gitlab/token',{token:'pat-9902'});
  await post(request,b+'/repositories',{repositoryIds:[32]});
  await post(api,b+'/sync');
  for(let i=0;i<50;i++) await post(api,(i===0?b:root)+'/tasks/drafts',{issueRepositoryId:32,issue:12,environment:'test'});
  const first=async()=> (await (await api.get(overview)).json()).sections.tasks;
  const more=cursor=>api.get(overview+'?cursor='+cursor);
  const before=await first();
  expect(before.count).toBe(51);
  expect(before.items).toHaveLength(50);
  expect((await (await more(before.nextCursor)).json()).sections.tasks.items).toHaveLength(1);
  await leave();
  expect([400,409]).toContain((await more(before.nextCursor)).status());
  expect(await first()).toMatchObject({count:50,nextCursor:null});
  await join();
  expect([400,409]).toContain((await more(before.nextCursor)).status());
  const current=await first();
  expect(current.count).toBe(51);
  expect((await more(current.nextCursor)).status()).toBe(200);
});
