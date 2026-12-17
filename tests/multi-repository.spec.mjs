import {test,expect} from '@playwright/test';
import {randomUUID} from 'node:crypto';

const get=async (api,url)=>(await api.get(url)).json();
async function post(api,url,data={}) {
  const r=await api.post(url,{data});
  expect(r.status(),await r.text()).toBe(200);
  return r.json();
}
async function setup(page,user,repositoryIds=[31,21]) {
  const api=page.request;
  await post(api,'/api/accounts',{account:'multi-'+randomUUID(),password:'multi-test'});
  const {id}=await post(api,'/api/projects',{name:'分仓发布'});
  const root='/api/projects/'+id;
  await post(api,'/api/gitlab/token',{token:'pat-'+user});
  const link=await post(api,root+'/repositories',{repositoryIds});
  return {api,id,root,link};
}
const state=(user,repo,mode)=>'http://127.0.0.1:18173/source-state?user='+user+'&repo='+repo+'&mode='+mode;
test('同号 MR 独立同步，重复事件去重，故障保留上次成功时间，恢复补齐缺失版本',async({page})=>{
  const {api,id,root,link}=await setup(page,901);
  const listing=async()=> (await get(api,root+'/repositories')).repositories;
  const before=await listing();
  expect(before.map(r=>r.connected)).toEqual([true,true]);
  let last=before.find(r=>r.id===31).lastSuccess;
  expect(Date.parse(last)).toBeGreaterThan(0);
  await page.goto('/projects.html?project='+id);
  await expect(page.locator('#sources')).toContainText('上次成功同步 20');
  last=(await listing()).find(r=>r.id===31).lastSuccess;
  await api.post(state(901,31,'fail'));
  await post(api,root+'/sync');
  const failed=(await listing()).find(r=>r.id===31);
  expect(failed).toMatchObject({connected:false,lastSuccess:last});
  const event={project:{id:21,path_with_namespace:'team/pay'},object_kind:'merge_request',user:{username:'mei'},
    object_attributes:{iid:12,action:'approved',updated_at:'2026-04-03T02:00:00Z',last_commit:{id:'b'.repeat(40)}}};
  const notify=secret=>api.post(root+'/gitlab-events',{headers:{'X-Gitlab-Token':secret},data:event});
  expect((await notify(link.hookSecrets[31])).ok()).toBeFalsy();
  for(let i=0;i<2;i++) expect((await notify(link.hookSecrets[21])).ok()).toBeTruthy();
  const decisions=()=>get(api,root+'/decisions');
  const docs=await decisions();
  expect(docs.find(d=>d.document.ref.repository==='team/pay' && d.document.ref.mr===12)
    .document.reviews.filter(r=>r.actor==='mei')).toHaveLength(1);
  await api.post(state(901,31,'update'));
  await api.delete(state(901,31,'fail'));
  await expect.poll(async()=> {
    const source=(await listing()).find(r=>r.id===31);
    return source?.connected && Date.parse(source.lastSuccess)>Date.parse(last);
  },{timeout:30000}).toBe(true);
  const recovered=await decisions();
  expect(recovered.filter(d=>d.document.ref.repository==='team/frontend' && d.document.ref.mr===12)
    .map(d=>d.document.ref.sha)).toEqual(['a'.repeat(40),'c'.repeat(40)]);
  expect(JSON.stringify(recovered.filter(d=>d.document.ref.repository==='team/frontend'))).not.toContain('mei');
});

test('检索按项目、仓库及业务范围筛选，原文固定版本，部分权限和失权后不泄露',async({page,request})=>{
  const {api,id,root}=await setup(page,902);
  await post(api,root+'/documents',{filename:'Spec.md',text:'正式环境支付失败后最多重试 6 次。'});
  const other=await post(api,'/api/projects',{name:'其他项目'});
  await post(api,'/api/projects/'+other.id+'/documents',{filename:'Spec.md',text:'禁止混入重试'});
  const search=(client,suffix='')=>get(client,root+'/search?q=重试'+suffix);
  const names=async suffix=>(await search(api,suffix)).hits.map(h=>h.repository).sort();
  expect(await names('')).toEqual(['shared','team/frontend','team/pay']);
  expect(await names('&source=local')).toEqual(['shared']);
  expect(await names('&source=21&source=31')).toEqual(['team/frontend','team/pay']);
  expect(await names('&source=31&business=payments&branch=release-31&asOf=2026-04-03')).toEqual(['team/frontend']);
  expect(await names('&source=31&branch=release-21')).toEqual([]);
  expect(await names('&source=21&asOf=2026-03-31')).toEqual([]);
  const historical=(await search(api,'&source=21&asOf=2026-04-01')).hits[0];
  expect((await get(api,historical.href)).document.reviews).toEqual([]);
  const old=(await search(api,'&source=21')).hits[0];
  await api.post(state(902,21,'update'));
  await post(api,root+'/sync');
  expect((await get(api,old.href)).document.ref.sha).toBe('b'.repeat(40));
  await page.goto('/projects.html?project='+id);
  await page.locator('#search input[name=q]').fill('重试');
  await page.locator('#search').getByLabel('team/frontend').check();
  await page.locator('#search button').click();
  await expect(page.locator('#matches button')).toHaveCount(1);
  await page.locator('#matches button').click();
  await expect(page.locator('#preview')).toContainText('team/frontend');
  await expect(page.locator('#preview')).toContainText('31 次');
  const guest='guest-'+randomUUID();
  await post(request,'/api/accounts',{account:guest,password:'member-pass'});
  await post(api,root+'/members',{account:guest});
  await post(request,root+'/accept');
  expect((await search(request)).hits).toHaveLength(1);
  await post(request,'/api/gitlab/token',{token:'pat-903'});
  await request.post(state(903,21,'revoke'));
  expect((await search(request)).hits.map(h=>h.repository).sort()).toEqual(['shared','team/frontend']);
  expect((await search(request,'&source=21')).hits).toEqual([]);
  expect((await request.get(old.href)).status()).toBe(404);
  await page.locator('#search').getByLabel('team/frontend').uncheck();
  await page.locator('#search').getByLabel('team/pay').check();
  await page.locator('#search button').click();
  await page.locator('#matches button').filter({hasText:'team/pay'}).first().click();
  await expect(page.locator('#preview')).toContainText('team/pay');
  await api.post(state(902,21,'revoke'));
  expect((await api.get(old.href)).status()).toBe(404);
  await page.getByRole('button',{name:'立即同步'}).click();
  await expect(page.locator('#sources')).not.toContainText('team/pay');
  await expect(page.locator('#search')).toContainText('team/frontend');
  await expect(page.locator('#project')).not.toContainText('team/pay');
});

test('文档票据跨仓库增删 MR，同号不合并，失权阻止开始，开始锁定整份清单',async({page})=>{
  const {api,id,root}=await setup(page,904,[32,31,21,12]);
  const tasks=root+'/tasks',ticket={issue:12,issueRepositoryId:32,environment:'production'};
  const picks=[{repositoryId:31,mr:35},{repositoryId:21,mr:86},{repositoryId:12,mr:23}];
  const draft=await post(api,tasks+'/drafts',{...ticket,mergeRequests:[...picks,picks[0]]});
  expect(draft.mergeRequests).toMatchObject(picks);
  const url=tasks+'/'+draft.id;
  const open=()=>get(api,url);
  const edit=(version,mergeRequests)=>api.put(url+'/draft',{data:{...ticket,version,mergeRequests}});
  const start=version=>api.post(url+'/start',{data:{version}});
  expect((await edit(1,[{repositoryId:33,mr:12}])).ok()).toBeFalsy();
  await page.goto('/projects.html?project='+id);
  await page.locator('#taskList button').first().click();
  const panel=page.locator('#taskReport');
  await expect(panel).toContainText('team/docs · 需求 #12');
  await panel.getByRole('button',{name:'移除 team/collab !23'}).click();
  await panel.getByText('保存草稿').click();
  await expect.poll(async()=>(await open()).mergeRequests.length).toBe(2);
  await panel.getByLabel('MR 所属仓库').selectOption('12');
  await panel.getByLabel('代码 MR').fill('23');
  await panel.getByText('添加 MR').click();
  await panel.getByText('保存草稿').click();
  await expect.poll(async()=>(await open()).mergeRequests.length).toBe(3);
  const same=[...picks,{repositoryId:31,mr:12},{repositoryId:21,mr:12}];
  expect((await edit(3,same)).ok()).toBeTruthy();
  await api.post(state(904,21,'revoke'));
  expect((await start(4)).ok()).toBeFalsy();
  expect((await edit(4,same)).ok()).toBeFalsy();
  const hidden=await open();
  expect(hidden.status).toBe('DRAFT');
  expect(JSON.stringify(hidden)).not.toContain('team/pay');
  await api.delete(state(904,21,'revoke'));
  const locked=await (await start(4)).json();
  expect(locked).toMatchObject({status:'IN_PROGRESS',canComplete:false,mergeRequests:same});
  expect((await edit(4,picks)).status()).toBe(409);
  expect((await api.post(url+'/complete',{data:{}})).status()).toBe(409);
  await page.reload();
  await page.locator('#taskList button').first().click();
  await expect(panel).toContainText('team/pay !12');
  await expect(panel).toContainText('team/frontend !12');
  await expect(panel.getByText('添加 MR')).toHaveCount(0);
});
