import {test,expect} from '@playwright/test';
import {randomUUID} from 'node:crypto';
import {startApp,stop} from './runtime-app.mjs';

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

test('同号提问先选可读仓库，追问沿用，更正后原文和批准记录随仓库切换',async({page})=>{
  const {api,id,root}=await setup(page,905);
  const ask=(question,options={})=>post(api,root+'/questions',{question,...options});
  const q='!12 正式环境支付失败后最多重试几次？';
  const local=await ask('team/pay '+q,{scope:{repositoryId:0}});
  expect(local.repositoryId).toBe(0);
  expect(local.citations).toEqual([]);
  for(const query of [q,'#12 发布验收写了什么？','Spec.md 支付重试几次？']) {
    const choices=await ask(query);
    expect(choices.citations).toEqual([]);
    expect(choices.candidates.map(r=>r.repository).sort()).toEqual(['team/frontend','team/pay']);
  }
  const first=await ask(q,{scope:{repositoryId:21}});
  expect(first.answer).toContain('21 次');
  expect((await get(api,first.citations[0].href)).document.ref).toMatchObject({repository:'team/pay',sha:'b'.repeat(40)});
  const next=await ask('几次？',{conversationId:first.id});
  expect(next.answer).toContain('21 次');
  const change=await ask('改查 team/frontend',{conversationId:next.id});
  expect(change.answer).toContain('31 次');
  expect((await get(api,change.citations[0].href+'?expand=true')).history.map(d=>d.ref.repository)).toEqual(['team/frontend']);
  await page.goto('/projects.html?project='+id);
  await page.getByLabel('你的问题').fill(q);
  await page.getByText('发送问题').click();
  const chat=page.locator('#conversation');
  await chat.getByRole('button',{name:'team/pay'}).click();
  await expect(chat).toContainText('21 次',{timeout:15000});
  await page.getByLabel('你的问题').fill('几次？');
  await page.getByText('发送问题').click();
  await expect(chat.locator('h3')).toHaveText('几次？');
  await expect(chat).toContainText('MR !12');
  await ask('CI/CD 中发布验收写了什么？',{scope:{repositoryId:21,issue:12}});
  await api.post(state(905,21,'fail'));
  await post(api,root+'/sync');
  const partial=await ask(q);
  expect(partial.answer).toMatch(/未覆盖全部资料[\s\S]*31 次/);
  await api.delete(state(905,21,'fail'));
  expect((await get(api,root+'/conversations/'+partial.id)).answer).toContain('未覆盖全部资料');
  await api.post(state(905,21,'revoke'));
  expect(JSON.stringify(await ask(q))).not.toContain('team/pay');
  expect((await api.get(first.citations[0].href)).status()).toBe(404);
});

test('推荐按完整需求身份去重，草稿可取舍，失权后不推荐',async({page})=>{
  const {api,id,root}=await setup(page,906,[32,31,21,12]);
  const url=root+'/tasks/candidates?issueRepositoryId=32&issue=12';
  expect((await get(api,url)).map(m=>m.repository+'!'+m.mr).sort()).toEqual(['team/frontend!35','team/pay!86']);
  await page.goto('/projects.html?project='+id);
  const form=page.locator('#newTask');
  await form.getByLabel('需求仓库').selectOption('32');
  await form.getByLabel('交付票据').fill('12');
  await form.getByLabel('目标环境').fill('production');
  await form.getByRole('button',{name:'纳入 team/pay !86'}).click();
  await form.getByText('新建任务草稿').click();
  await expect(page.locator('#taskReport h3')).toContainText('草稿');
  const [task]=await get(api,root+'/tasks');
  expect((await get(api,root+'/tasks/'+task.id)).mergeRequests).toEqual([{repositoryId:21,repository:'team/pay',mr:86}]);
  await page.locator('#taskReport').getByRole('button',{name:'移除 team/pay !86'}).click();
  const locked=await post(api,root+'/tasks/'+task.id+'/start',{version:1});
  await api.post(state(906,12,'update'));
  expect((await get(api,url)).map(m=>m.repository)).toContain('team/collab');
  const unchanged=await get(api,root+'/tasks/'+task.id);
  expect(unchanged.mergeRequests).toEqual(locked.mergeRequests);
  expect(unchanged.snapshots).toEqual(locked.snapshots);
  await api.delete(state(906,12,'update'));
  await api.post(state(906,31,'revoke'));
  expect((await get(api,url)).map(m=>m.repository)).toEqual(['team/pay']);
});

test('跨仓逐项核对隔离同号 MR 审批，保留缺口、依赖和待联调项',async({page,request})=>{
  const {api,id,root}=await setup(page,907,[32,31,21,12]);
  const tasks=root+'/tasks';
  const mergeRequests=[{repositoryId:31,mr:12},{repositoryId:21,mr:12}];
  const draft=await post(api,tasks+'/drafts',{issueRepositoryId:32,issue:12,environment:'production',mergeRequests});
  const url=tasks+'/'+draft.id;
  const started=await post(api,url+'/start',{version:1});
  expect(started).toMatchObject({status:'IN_PROGRESS',canComplete:false});
  expect(started.snapshots).toHaveLength(1);
  const [single,joint,gap,unknown,pending,blocked]=started.snapshots[0].items;
  expect(single).toMatchObject({approval:'已获批',implementation:'符合',test:'通过',todo:'',
    merges:[{repository:'team/frontend',mr:12,sha:'a'.repeat(40),review:'已获批'}]});
  expect(single.evidence.some(e=>e.url.includes('/team/docs/-/blob/'))).toBeTruthy();
  expect(single.merges[0].evidence.some(e=>e.url.endsWith('/payments/Retry.java'))).toBeTruthy();
  expect(joint).toMatchObject({test:'待测试',merges:[{test:'通过'},{test:'通过',repository:'team/pay',mr:12,sha:'b'.repeat(40),review:'审批规则尚未满足'}]});
  expect(gap.implementation).toBe('缺口');
  expect(unknown.implementation).toBe('无法确定');
  expect(pending.approval).toBe('等待批准');
  expect(pending.evidence.some(e=>e.url.endsWith('/team/docs/-/issues/12'))).toBeTruthy();
  expect(blocked.approval).toBe('等待依赖项获批');
  expect((await api.post(url+'/complete',{data:{revision:1,sha:single.merges[0].sha}})).status()).toBe(409);
  await page.goto('/projects.html?project='+id);
  await page.locator('#taskList button').first().click();
  const panel=page.locator('#taskReport');
  for(const label of ['待审修改建议','讨论意见','team/frontend !12','team/pay !12','待测试']) await expect(panel).toContainText(label);
  const guest='report-'+randomUUID();
  await post(request,'/api/accounts',{account:guest,password:'member-pass'});
  await post(api,root+'/members',{account:guest});
  await post(request,root+'/accept');
  await post(request,'/api/gitlab/token',{token:'pat-908'});
  await request.post(state(908,21,'revoke'));
  const limited=await get(request,url);
  expect(limited.snapshots.at(-1).items.map(i=>i.scenario)).toEqual([single.scenario]);
  expect(limited.snapshots.at(-1).items[0].merges[0].review).toBe('待核实');
  expect(JSON.stringify(limited)).not.toMatch(/team\/pay|reviewer31/);
  await request.post(state(908,32,'revoke'));
  const frontOnly=await get(request,url);
  expect(frontOnly.snapshots.at(-1).items).toMatchObject([{scenario:single.scenario,approval:'待核实',test:'通过'}]);
  expect(JSON.stringify(frontOnly)).not.toMatch(/team\/(docs|pay)|联调失败|reviewer31/);
  await api.post(state(907,31,'update'));
  await post(api,root+'/sync');
  const current=(await get(api,url)).snapshots.at(-1).items[0];
  expect(current.merges[0]).toMatchObject({sha:'c'.repeat(40),review:'新提交待审阅'});
  await api.post(state(907,21,'revoke'));
  const copy=await post(api,url+'/copy');
  expect(copy.mergeRequests.map(m=>m.repository)).toEqual(['team/frontend']);
  expect(JSON.stringify(copy)).not.toContain('team/pay');
  expect(JSON.stringify(await get(api,url))).not.toContain('team/pay');
  await api.delete(state(907,21,'revoke'));
  await post(api,url+'/cancel',{reason:'遗漏数据库改动'});
  const replacement=await post(api,url+'/copy');
  const newUrl=tasks+'/'+replacement.id;
  const saved=await api.put(newUrl+'/draft',{data:{version:1,environment:'production',
    mergeRequests:[...mergeRequests,{repositoryId:12,mr:23}]}});
  expect(saved.ok()).toBeTruthy();
  const restarted=await post(api,newUrl+'/start',{version:2});
  expect(restarted.mergeRequests.map(m=>m.mr)).toEqual([12,12,23]);
  expect((await get(api,url)).status).toBe('CANCELLED');
});

test('业务问答按来源核权，缓存、进度、追问、重开与旧引用遵守当前权限',async({page,request})=>{
  test.setTimeout(90000);
  const {api,id,root}=await setup(page,909);
  await post(api,root+'/documents',{filename:'说明.md',text:'正式环境支付失败后最多重试 6 次。'});
  const question='正式环境支付失败后最多重试几次？';
  const ask=(client,options={})=>post(client,root+'/questions',{question,...options});
  const full=await ask(api);
  expect(full.answer).toMatch(/21 次/);
  expect(full.answer).toContain('31 次');
  expect(full.answer).toContain('待审修改建议');
  expect(full.answer).toContain('42 次');
  const old=full.citations.find(c=>c.repository==='team/pay').href;
  const named=await ask(api,{question:'改查 team/pay',conversationId:full.id});
  expect(named.answer).toContain('21 次');
  expect((await get(api,old)).document.reviews[0].action).toBe('approval');
  const url=root+'/conversations/'+full.id;
  expect((await get(api,url)).answer).toEqual(full.answer);
  const local=await ask(api,{scope:{repositoryId:0}});
  expect(local.answer).toContain('6 次');
  expect(local.answer).not.toMatch(/31 次|21 次/);
  const guest='member-'+randomUUID();
  await post(request,'/api/accounts',{account:guest,password:'member-pass'});
  await post(api,root+'/members',{account:guest});
  await post(request,root+'/accept');
  await post(request,'/api/gitlab/token',{token:'pat-930'});
  await request.post(state(930,21,'revoke'));
  for(const link of [url,old,url+'/events']) expect((await request.get(link)).status()).toBe(404);
  const limited=await ask(request);
  const own=root+'/conversations/'+limited.id;
  for(const result of [limited,await post(request,own+'/resume'),await ask(request,{question:'几次？',conversationId:limited.id}),
    await (await request.get(own+'/events')).text()]) expect(JSON.stringify(result)).not.toMatch(/team\/pay|21 次|bbbbbbbb/);
  expect(limited.answer).toContain('31 次');
  await api.post(state(909,21,'fail'));
  await post(api,root+'/sync');
  const offline=await ask(api);
  expect(offline.answer).toContain('未覆盖全部资料');
  expect(offline.answer).toContain('31 次');
  expect(offline.answer).toContain('6 次');
  await api.delete(state(909,21,'fail'));
  await api.post(state(909,21,'revoke'));
  await page.goto('/projects.html?project='+id+'&conversation='+full.id);
  await expect(page.locator('#conversation')).toContainText('31 次');
  await expect(page.locator('#project')).not.toContainText('team/pay');
  expect(JSON.stringify(await get(api,url))).not.toMatch(/team\/pay|21 次|bbbbbbbb/);
  expect((await api.get(old)).status()).toBe(404);
  const reopened=await get(api,root+'/conversations/'+named.id);
  expect(JSON.stringify(reopened)).not.toMatch(/team\/pay|21 次|bbbbbbbb/);
  await api.delete(state(909,21,'revoke'));
  expect((await get(api,url)).answer).toContain('21 次');
  expect((await api.delete('/api/gitlab')).ok()).toBe(true);
  expect((await api.get(old)).status()).toBe(404);
});

test('联调测试必须匹配清单的所有版本、环境、配置与场景，保留失败和矛盾依据',async({page})=>{
  test.setTimeout(90000);
  const {api,id,root}=await setup(page,931,[32,31,21]);
  const tasks=root+'/tasks',versions=[{repositoryId:31,mr:12,sha:'a'.repeat(40)},{repositoryId:21,mr:12,sha:'b'.repeat(40)}];
  const target={environment:'production',configuration:'blue'};
  const draft=await post(api,tasks+'/drafts',{issueRepositoryId:32,issue:12,...target,mergeRequests:versions});
  const url=tasks+'/'+draft.id;
  const started=await post(api,url+'/start',{version:1});
  const [single,joint]=started.snapshots[0].items;
  expect(single.test).toBe('通过');
  expect(joint).toMatchObject({test:'待测试',merges:[{test:'通过'},{test:'通过'}]});
  expect(joint.todo).toContain('联调测试');
  await page.goto('/projects.html?project='+id);
  await page.locator('#taskList button').first().click();
  const panel=page.locator('#taskReport details[open]');
  await expect(panel).toContainText('补充联调测试');
  const results=async rows=>{
    await post(api,'http://127.0.0.1:18173/integration?user=931',rows);
    return (await get(api,url)).snapshots;
  };
  const pass={...target,scenario:joint.scenario,versions,result:'pass'};
  const wrong=[{...pass,environment:'sandbox'},{...pass,configuration:'red'},{...pass,versions:versions.slice(1)},
    {...pass,versions:[versions[0],{...versions[1],sha:'d'.repeat(40)}]},{...pass,scenario:'别的场景'}];
  expect(await results(wrong)).toEqual(started.snapshots);
  const fail={...pass,result:'fail'};
  const failed=(await results([...wrong,fail])).at(-1).items[1];
  expect(failed).toMatchObject({test:'失败',todo:expect.stringContaining('复测')});
  const history=await results([...wrong,fail,pass]);
  expect(history.at(-1).items[1]).toMatchObject({test:'结果矛盾',todo:expect.stringContaining('复测')});
  expect(history.at(-1).items[1].integration.map(e=>e.url.split('#').at(-1))).toEqual(['note_106','note_107']);
  expect(history.some(s=>s.items[1].test==='失败')).toBe(true);
  expect((await api.post(url+'/complete',{data:{}})).status()).toBe(409);
  await page.reload();
  await page.locator('#taskList button').first().click();
  await expect(panel.getByText('联调测试证据',{exact:true})).toBeVisible();
  await expect(panel.locator('a[href*="#note_106"]')).toHaveCount(1);
  const next=await post(api,tasks+'/drafts',{issueRepositoryId:32,issue:12,...target,mergeRequests:versions});
  await post(api,'http://127.0.0.1:18173/integration?user=931',wrong);
  const second=tasks+'/'+next.id;
  await post(api,second+'/start',{version:1});
  await post(api,'http://127.0.0.1:18173/integration?user=931',[...wrong,{...pass,versions:versions.toReversed()}]);
  const checked=(await get(api,second)).snapshots.at(-1).items;
  expect(checked[0]).toEqual(single);
  expect(checked[1].test).toBe('通过');
  expect(checked[2].test).toBe('待测试');
});

test('逐个处理所有依赖任务后才能解除，原仓库重连恢复历史，同名镜像不继承引用',async({page,request})=>{
  test.setTimeout(90000);
  const {api,id,root,link}=await setup(page,933,[31,21,32]);
  const tasks=root+'/tasks',url=root+'/repositories/',remove=n=>api.delete(url+n);
  const guest='detach-'+randomUUID();
  await post(request,'/api/accounts',{account:guest,password:'member-pass'});
  await post(api,root+'/members',{account:guest});
  await post(request,root+'/accept');
  await post(request,'/api/gitlab/token',{token:'pat-934'});
  expect((await request.delete(url+31)).status()).toBe(403);
  const question='正式环境支付失败后最多重试几次？';
  const chat=await post(api,root+'/questions',{question});
  const old=chat.citations.find(c=>c.repository==='team/frontend').href;
  const direct=(await get(api,root+'/search?q=重试&source=31')).hits[0].href;
  const original=await get(api,old);
  const other=await post(api,'/api/projects',{name:'另一个项目'});
  await post(api,'/api/projects/'+other.id+'/repositories',{repositoryIds:[31]});
  const active=[];
  for(let i=0;i<2;i++){
    const draft=await post(api,tasks+'/drafts',{issueRepositoryId:32,issue:12,environment:'production',
      mergeRequests:[{repositoryId:31,mr:12},{repositoryId:21,mr:12}]});
    await post(api,tasks+'/'+draft.id+'/start',{version:1});
    active.push(draft.id);
  }
  const blocked=await remove(32);
  expect(blocked.status()).toBe(409);
  expect((await blocked.json()).tasks.sort()).toEqual(active.toSorted());
  await page.goto('/projects.html?project='+id);
  page.on('dialog',d=>d.accept());
  const button=page.getByRole('button',{name:'解除关联 team/frontend'});
  await button.click();
  await expect(page.getByRole('alert')).toContainText('先完成或取消');
  await post(api,tasks+'/'+active[0]+'/cancel',{reason:'停止发布'});
  expect((await remove(31)).status()).toBe(409);
  const frozen=await post(api,tasks+'/'+active[1]+'/cancel',{reason:'停止发布'});
  await button.click();
  await expect(page.locator('#sources')).not.toContainText('team/frontend');
  expect((await api.get(old)).status()).toBe(404);
  expect((await api.get(direct)).status()).toBe(404);
  const remaining=await get(api,root+'/conversations/'+chat.id);
  expect(remaining.answer).toContain('21 次');
  expect(JSON.stringify(remaining)).not.toMatch(/team\/frontend|31 次/);
  expect((await get(api,root+'/search?q=重试&source=31')).hits).toEqual([]);
  expect((await get(api,'/api/projects/'+other.id+'/repositories')).repositories[0].id).toBe(31);
  const hook=await api.post(root+'/gitlab-events',{headers:{'X-Gitlab-Token':link.hookSecrets[31]},
    data:{project:{id:31,path_with_namespace:'team/frontend'},object_kind:'merge_request',object_attributes:{iid:12}}});
  expect(hook.ok()).toBe(false);
  await api.post(state(933,'replacement','update'));
  await post(api,root+'/repositories',{repositoryIds:[41]});
  expect((await get(api,root+'/search?q=重试&source=41')).hits).toHaveLength(1);
  for(const href of [old,direct]) expect((await api.get(href)).status()).toBe(404);
  expect(JSON.stringify(await get(api,tasks+'/'+active[1]))).not.toContain('team/frontend');
  expect((await remove(41)).ok()).toBe(true);
  await api.delete(state(933,'replacement','update'));
  await api.post(state(933,31,'update'));
  await api.post(state(934,31,'revoke'));
  await post(api,root+'/repositories',{repositoryIds:[31]});
  await post(api,root+'/sync');
  expect((await get(api,old)).document).toEqual(original.document);
  expect((await get(api,direct)).document.ref.sha).toBe('a'.repeat(40));
  expect((await get(api,root+'/search?q=重试&source=31')).hits.map(h=>h.version)).toContain('c'.repeat(40));
  expect((await request.get(direct)).status()).toBe(404);
  expect((await get(api,tasks+'/'+active[1])).history).toEqual(frozen.history);
});

test('前端成员接手时只见独立条目，联调记录按本人可读的 CI 原文核实',async({page,browser,baseURL})=>{
  test.setTimeout(60000);
  const {api,id,root}=await setup(page,935);
  const viewer=await browser.newPage({baseURL}),member=viewer.request;
  try {
    const account='heir-'+randomUUID();
    await post(member,'/api/accounts',{account,password:'member-pass'});
    await post(api,root+'/members',{account});
    await post(member,root+'/accept');
    await post(member,'/api/gitlab/token',{token:'pat-936'});
    await member.post(state(936,21,'revoke'));
    const tasks=root+'/tasks';
    const draft=await post(api,tasks+'/drafts',{issueRepositoryId:31,issue:12,environment:'production',
      mergeRequests:[{repositoryId:31,mr:12},{repositoryId:21,mr:12}]});
    const url=tasks+'/'+draft.id;
    const opened=await post(api,url+'/start',{version:1});
    expect(opened.snapshots[0].items[1].integrationTest).toBe('通过');
    const read=()=>get(member,url);
    await viewer.goto('/projects.html?project='+id);
    await viewer.getByRole('button',{name:'查看交付任务'}).click();
    const panel=viewer.locator('#taskReport');
    await expect(panel).toContainText('生产环境失败后最多重试 5 次');
    await expect(panel).not.toContainText(/联调失败|team\/pay|bbbbbbbb/);
    const moved=await post(api,url+'/transfer',{account});
    expect(moved.mergeRequests).toEqual(opened.mergeRequests);
    const limited=await read();
    expect(limited).toMatchObject({owner:account,status:'IN_PROGRESS',canRead:false,canComplete:false});
    const data={responsibilityVersion:limited.responsibilityVersion,revision:1,versions:opened.snapshots[0].versions};
    expect((await member.post(url+'/read',{data})).status()).toBe(409);
    expect(JSON.stringify(limited)).not.toMatch(/联调失败|team\/pay|bbbbbbbb/);
    expect((await member.post(url+'/complete',{data:{}})).status()).toBe(409);
    expect((await api.post(url+'/complete',{data:{}})).status()).toBe(403);
    await member.delete(state(936,21,'revoke'));
    expect((await read()).snapshots.at(-1).items[1].integrationTest).toBe('通过');
    await member.post(state(936,31,'update'));
    const history=(await read()).snapshots;
    expect(history[0].items[1].integrationTest).toBe('待测试');
    expect(history[0].items[1].integration??[]).toEqual([]);
  } finally {await viewer.close();}
});

test('解除首仓后可直接查剩余仓库，最后一个仓库解除后仅查本地资料',async({page})=>{
  const {api,root}=await setup(page,937);
  const question='正式环境支付失败后最多重试几次？';
  const detach=async id=>expect((await api.delete(root+'/repositories/'+id)).ok()).toBeTruthy();
  await detach(31);
  const answer=await post(api,root+'/questions',{question});
  expect(answer.run.status).toBe('complete');
  expect(answer.answer).toContain('21 次');
  await detach(21);
  expect((await get(api,root+'/connection')).associated).toBe(false);
  expect((await get(api,root+'/repositories')).repositories).toEqual([]);
  expect((await post(api,root+'/questions',{question})).citations).toEqual([]);
});

test('断开期间改名的原仓库按数字身份恢复原文、审批和检索书签',async({page})=>{
  const {api,root}=await setup(page,938,[31]);
  const first=await post(api,root+'/questions',{question:'正式环境支付失败后最多重试几次？'});
  const href=first.citations[0].href;
  const search=(await get(api,root+'/search?q=重试')).hits[0].href;
  expect((await api.delete(root+'/repositories/31')).ok()).toBe(true);
  await api.post(state(938,'rename','update'));
  await post(api,root+'/repositories',{repositoryIds:[31]});
  for(const link of [href,search]){
    const {document}=await get(api,link);
    expect(document.fileUrl).toContain('/team/renamed/');
    expect(document.reviews.map(r=>r.action)).toEqual(['approval']);
    expect(document.text).toContain('31 次');
  }
  expect((await get(api,root+'/conversations/'+first.id)).answer).toContain('31 次');
});

const original=[{repositoryId:31,mr:12,sha:'a'.repeat(40)},{repositoryId:21,mr:12,sha:'b'.repeat(40)}];
const revised=[original[0],{...original[1],sha:'c'.repeat(40)}];
const retest={scenario:'联调失败后最多重试 5 次。',versions:revised,environment:'production',result:'pass'};
function confirmation(view) {
  const {revision,versions}=view.snapshots.at(-1);
  return {responsibilityVersion:view.responsibilityVersion,revision,versions};
}
async function readVerified(api,url,view) {
  const data=confirmation(view);
  expect((await post(api,url+'/read',data)).canComplete).toBe(true);
  return data;
}
async function versionedTask(page,user) {
  const setupResult=await setup(page,user,[32,31,21]);
  const {root,api}=setupResult;
  const draft=await post(api,root+'/tasks/drafts',{issueRepositoryId:32,issue:12,environment:'production',mergeRequests:original});
  const url=root+'/tasks/'+draft.id;
  const started=await post(api,url+'/start',{version:1});
  const tests=rows=>post(api,'http://127.0.0.1:18173/integration?user='+user,rows);
  return {...setupResult,url,started,tests};
}
test('上线问答隔离单仓 MR 故障，历史对话也只展示可核实的独立条目',async({page})=>{
  const {api,root,url}=await versionedTask(page,955);
  const ask=scope=>post(api,root+'/questions',{question:'上线了吗？',scope});
  const before=await ask({});
  expect(before.answer).toContain(retest.scenario);
  for(const endpoint of [21,'approval','deployment','metadata','tree']) {
    await api.post(state(955,endpoint,'fail'));
    const chats=[await ask({repositoryId:31,mr:12}),await ask({})];
    if(endpoint!=='deployment') chats.push(await get(api,root+'/conversations/'+before.id));
    for(const chat of chats) {
      expect(chat.answer).toContain('team/frontend !12');
      expect(chat.answer).toContain('未覆盖全部资料');
      expect(chat.answer).toContain('生产环境失败后最多重试 5 次。');
      expect(chat.answer).not.toContain(original[1].sha);
      expect(JSON.stringify(chat)).not.toMatch(/team\/pay|联调失败|reviewer21/);
    }
    expect((await api.get(url)).status()).toBe(502);
    await api.delete(state(955,endpoint,'fail'));
  }
  expect((await get(api,root+'/conversations/'+before.id)).answer).toContain(retest.scenario);
});

test('在办任务的仓库改名后可重新核实测试，证据只指向同一 ID 的现路径',async({page})=>{
  const {api,root,url,started}=await versionedTask(page,956);
  expect(started).toMatchObject({canRead:true,read:false,canComplete:false});
  expect(started.snapshots.at(-1).verified).toBe(true);
  await api.post(state(956,'rename','update'));
  await post(api,root+'/repositories',{repositoryIds:[31]});
  const current=await get(api,url);
  expect(current.status).toBe('IN_PROGRESS');
  expect(current.snapshots.at(-1).versions).toEqual(original);
  expect(current.snapshots.at(-1).items[0].merges[0].repository).toBe('team/renamed');
  expect(JSON.stringify(current.snapshots)).not.toContain('team/frontend');
  expect(current).toMatchObject({canRead:true,read:false,canComplete:false});
  await readVerified(api,url,current);
});

test('仓库改名并切换版本后回滚，原组合的 CI 联调失败仍阻止完成',async({page})=>{
  const {api,root,url,tests}=await versionedTask(page,957);
  await api.post(state(957,'failed-ci','update'));
  expect((await get(api,url)).snapshots.at(-1).items[1].integrationTest).toBe('结果矛盾');
  await api.delete(state(957,'failed-ci','update'));
  await api.post(state(957,'rename','update'));
  await api.post(state(957,21,'update'));
  await post(api,root+'/repositories',{repositoryIds:[31]});
  await tests([retest]);
  const updated=await get(api,url);
  expect(updated).toMatchObject({canRead:true,read:false,canComplete:false});
  await readVerified(api,url,updated);
  await api.delete(state(957,21,'update'));
  const back=await get(api,url);
  expect(back.snapshots.at(-1).versions).toEqual(original);
  expect(back.snapshots.at(-1).verified).toBe(false);
  expect(back).toMatchObject({canRead:false,read:false,canComplete:false});
  expect((await api.post(url+'/read',{data:confirmation(back)})).status()).toBe(409);
  expect((await api.post(url+'/complete',{data:confirmation(back)})).status()).toBe(409);
});

test('不同单仓任务的上线问答按任务隔离故障并保留部分覆盖提示',async({page})=>{
  const {api,root}=await setup(page,958,[31,21]);
  await api.post(state(958,'branches','update'));
  for(const issueRepositoryId of [31,21]) {
    const draft=await post(api,root+'/tasks/drafts',{issueRepositoryId,issue:12,mr:12,environment:'production'});
    await post(api,root+'/tasks/'+draft.id+'/start',{version:1});
  }
  const ask=()=>post(api,root+'/questions',{question:'上线了吗？'});
  const before=await ask();
  expect(before.answer).toContain(original[1].sha);
  await api.post(state(958,21,'fail'));
  const during=await ask();
  for(const chat of [during,await get(api,root+'/conversations/'+before.id)]) {
    expect(chat.answer).toContain(original[0].sha);
    expect(chat.answer).toContain('未覆盖全部资料');
    expect(chat.answer).not.toContain(original[1].sha);
    expect(JSON.stringify(chat.deliverySources)).not.toContain('team/pay');
  }
  await api.delete(state(958,21,'fail'));
  expect((await get(api,root+'/conversations/'+during.id)).answer).toContain('未覆盖全部资料');
  expect((await get(api,root+'/conversations/'+before.id)).answer).toContain(original[1].sha);
});

test('仓库改名后已由构建日志纠正的失败不会重新造成矛盾',async({page})=>{
  const {api,root,url,started}=await versionedTask(page,959);
  expect(started).toMatchObject({canRead:true,read:false,canComplete:false});
  expect(started.snapshots.at(-1).verified).toBe(true);
  expect(started.snapshots[0].items[0].evidence.some(e=>e.url.endsWith('delivery-trace.json'))).toBe(true);
  await api.post(state(959,'rename','update'));
  await post(api,root+'/repositories',{repositoryIds:[31]});
  const current=await get(api,url);
  expect(current.snapshots.at(-1).items[0].test).toBe('通过');
  expect(current).toMatchObject({canRead:true,read:false,canComplete:false});
  await readVerified(api,url,current);
  await api.post(state(959,31,'update'));
  expect((await get(api,url)).snapshots.at(-1).versions[0].sha).toBe('c'.repeat(40));
  await api.delete(state(959,31,'update'));
  const back=await get(api,url);
  expect(back.snapshots.at(-1).items[0].test).toBe('通过');
  expect(back).toMatchObject({canRead:true,read:false,canComplete:false});
  await readVerified(api,url,back);
  await api.post(state(959,'trace','revoke'));
  expect((await get(api,url)).canComplete).toBe(false);
});

test('按票据仓库和编号缩小上线查询后仍可核实同仓 MR',async({page})=>{
  const {api,root}=await setup(page,960,[31,21]);
  const draft=await post(api,root+'/tasks/drafts',{issueRepositoryId:31,issue:12,environment:'production',mergeRequests:original});
  await post(api,root+'/tasks/'+draft.id+'/start',{version:1});
  const chat=await post(api,root+'/questions',{question:'上线了吗？',scope:{repositoryId:31,issue:12}});
  expect(chat.answer).toContain('team/frontend !12');
  expect(chat.answer).toContain('未覆盖全部资料');
  expect(JSON.stringify(chat)).not.toContain('team/pay');
});

test('单仓在办任务改名后再改回，历次快照均按同一仓库重新取证',async({page})=>{
  const {api,root}=await setup(page,961,[31]);
  const draft=await post(api,root+'/tasks/drafts',{issueRepositoryId:31,issue:12,mr:12,environment:'production'});
  const url=root+'/tasks/'+draft.id;
  await post(api,url+'/start',{version:1});
  let chat;
  for(const renamed of [true,false]) {
    const toggle=state(961,'rename','update');
    if(renamed) await api.post(toggle); else await api.delete(toggle);
    await post(api,root+'/repositories',{repositoryIds:[31]});
    const response=await api.get(url);
    expect(response.status()).toBe(200);
    const view=await response.json();
    expect(view.snapshots.at(-1).items[0].test).toBe('通过');
    expect(view).toMatchObject({read:false,canComplete:false});
    expect(JSON.stringify(view.snapshots)).not.toContain(renamed?'team/frontend':'team/renamed');
    chat=renamed?await post(api,root+'/questions',{question:'上线了吗？'}):await get(api,root+'/conversations/'+chat.id);
    expect(chat.answer).toContain('已上线');
    const path=renamed?'team/renamed':'team/frontend';
    expect(chat.deliverySources.some(s=>s.url.includes(path+'/-/environments/1/deployments/42'))).toBe(true);
  }
});

async function inviteReviewer(api,root,member,user) {
  const account='reviewer-'+randomUUID();
  await post(member,'/api/accounts',{account,password:'member-pass'});
  await post(api,root+'/members',{account});
  await post(member,root+'/accept');
  await post(member,'/api/gitlab/token',{token:'pat-'+user});
  return account;
}

test('票据明确要求前后端联调时只选前端不能开始，补齐清单后可核对',async({page})=>{
  const {api,root}=await setup(page,950,[32,31,21]);
  await api.post(state(950,'explicit','update'));
  for(const issueRepositoryId of [32,31]) {
    const input={issueRepositoryId,issue:12,environment:'production',mergeRequests:[original[0]]};
    const draft=await post(api,root+'/tasks/drafts',input);
    const url=root+'/tasks/'+draft.id;
    expect((await api.post(url+'/start',{data:{version:1}})).status()).toBe(409);
    expect((await get(api,url)).status).toBe('DRAFT');
    expect((await api.put(url+'/draft',{data:{...input,version:1,mergeRequests:original}})).ok()).toBe(true);
    const started=await post(api,url+'/start',{version:2});
    expect(started.snapshots[0].items[1].integrationTest).toBe('通过');
  }
});

test('撤批通知漏送时完成前复核当前审批状态',async({page})=>{
  const {api,root,link}=await setup(page,951,[32,31,21]);
  await api.post(state(951,'no-rules','update'));
  const event={project:{id:21,path_with_namespace:'team/pay'},object_kind:'merge_request',user:{username:'mei'},
    object_attributes:{iid:12,action:'approved',updated_at:'2026-04-03T02:00:00Z',last_commit:{id:original[1].sha}}};
  expect((await api.post(root+'/gitlab-events',{headers:{'X-Gitlab-Token':link.hookSecrets[21]},data:event})).ok()).toBe(true);
  const draft=await post(api,root+'/tasks/drafts',{issueRepositoryId:32,issue:12,environment:'production',mergeRequests:original});
  const url=root+'/tasks/'+draft.id;
  const started=await post(api,url+'/start',{version:1});
  const data=await readVerified(api,url,started);
  await api.post(state(951,'withdraw-pay','update'));
  expect((await api.post(url+'/complete',{data})).status()).toBe(409);
  expect((await get(api,url)).snapshots.at(-1).items[1].todo).toContain('核实 MR 审批');
});

test('历史报告按仓库 ID 恢复改名后的版本和证据',async({page})=>{
  const {api,root,url,started}=await versionedTask(page,952);
  await post(api,url+'/cancel',{reason:'停止发布'});
  expect((await api.delete(root+'/repositories/31')).ok()).toBe(true);
  await api.post(state(952,'rename','update'));
  await post(api,root+'/repositories',{repositoryIds:[31]});
  const snapshot=(await get(api,url)).snapshots[0];
  expect(snapshot.versions).toEqual(original);
  expect(snapshot.items.map(i=>i.test)).toEqual(started.snapshots[0].items.map(i=>i.test));
  expect(snapshot.items[0].merges[0].repository).toBe('team/renamed');
  expect(snapshot.items[0].evidence.some(e=>e.url.includes('/team/renamed/'))).toBe(true);
  expect(JSON.stringify(snapshot)).not.toContain('team/frontend');
});

test('上线问答包含多仓任务，重开时只保留可独立核实的内容',async({page})=>{
  const {api,root}=await versionedTask(page,953);
  const chat=await post(api,root+'/questions',{question:'上线了吗？'});
  expect(chat.answer).toContain(retest.scenario);
  expect(chat.answer).toContain('实际部署待确认');
  expect(chat.deliverySources.some(s=>s.url.includes('team/pay/'))).toBe(true);
  await api.post(state(953,21,'revoke'));
  const read=await get(api,root+'/conversations/'+chat.id);
  expect(read.answer).toContain('生产环境失败后最多重试 5 次。');
  // The readable ticket repository and the restricted backend share the same SHA.
  expect(read.answer).not.toContain(original[1].sha);
  expect(JSON.stringify(read)).not.toMatch(/team\/pay|reviewer21|联调失败/);
  expect(read.deliverySources.some(s=>s.url.includes('team/docs/'))).toBe(true);
});

test('按分支查上线只匹配所属仓库的同号 MR，单仓报告在改名后仍可回查',async({page})=>{
  const {api,root}=await setup(page,954,[31,21]);
  await api.post(state(954,'branches','update'));
  const create=async issueRepositoryId=>{
    const draft=await post(api,root+'/tasks/drafts',{issueRepositoryId,issue:12,mr:12,environment:'production'});
    const url=root+'/tasks/'+draft.id;
    await post(api,url+'/start',{version:1});
    return url;
  };
  const front=await create(31);
  await create(21);
  const chat=await post(api,root+'/questions',{question:'上线了吗？',scope:{branch:'release-31'}});
  expect(chat.answer).toContain(original[0].sha);
  expect(chat.answer).not.toContain(original[1].sha);
  const frozen=await post(api,front+'/cancel',{reason:'取消前端发布'});
  expect((await api.delete(root+'/repositories/31')).ok()).toBe(true);
  await api.post(state(954,'rename','update'));
  await post(api,root+'/repositories',{repositoryIds:[31]});
  const reopened=await get(api,front);
  expect(reopened.target.repository).toBe('team/renamed');
  expect(reopened.snapshots[0].items.map(i=>i.test)).toEqual(frozen.snapshots[0].items.map(i=>i.test));
  expect(JSON.stringify(reopened)).not.toContain('team/frontend');
  expect((await post(api,front+'/copy')).target.repository).toBe('team/renamed');
});

test('后端新提交只影响关联场景，重复通知和同提交补测保留每组版本及独立判断',async({page,request})=>{
  test.setTimeout(90000);
  const {api,id,root,url,started,tests,link}=await versionedTask(page,940);
  const before=started.snapshots[0];
  expect(before.items[1].integrationTest).toBe('通过');
  expect(before.versions).toEqual(original);
  await inviteReviewer(api,root,request,941);
  for(const user of [940,941]) await api.post(state(user,21,'update'));
  const event={project:{id:21,path_with_namespace:'team/pay'},object_kind:'merge_request',
    object_attributes:{iid:12,action:'update',last_commit:{id:revised[1].sha}}};
  for(let i=0;i<2;i++) expect((await api.post(root+'/gitlab-events',{
    headers:{'X-Gitlab-Token':link.hookSecrets[21]},data:event})).ok()).toBeTruthy();
  // A viewer cannot refresh the owner's report. The event must update it independently.
  await expect.poll(async()=> (await get(request,url)).snapshots.at(-1).versions,{timeout:30000}).toEqual(revised);
  const changed=await get(api,url);
  expect(changed.mergeRequests).toEqual(started.mergeRequests);
  expect(changed.snapshots).toHaveLength(2);
  expect(changed.snapshots[0]).toEqual(before);
  expect(changed.snapshots[1].items[0]).toEqual(before.items[0]);
  expect(changed.snapshots[1].items[1]).toMatchObject({integrationTest:'待测试',merges:[{test:'通过'},{test:'通过'}]});
  await page.goto('/projects.html?project='+id);
  await page.locator('#taskList button').first().click();
  const panel=page.locator('#taskReport details[open]');
  await expect(panel).toContainText('bbbbbbbb → cccccccc');
  await expect(panel).toContainText('联调测试 · 待测试');
  await tests([retest]);
  await page.getByRole('button',{name:'重新核对'}).click();
  await expect(panel).toContainText('联调测试 · 通过');
  const updated=await get(api,url);
  expect(updated.snapshots).toHaveLength(3);
  expect(updated.snapshots.at(-1).items[0]).toEqual(before.items[0]);
  expect(updated.snapshots.at(-1).items[1].integration.map(e=>e.url.split('#').at(-1))).toEqual(['note_101']);
});

test('多版本报告须由现任负责人亲自查看并确认，完成后保留报告和版本',async({page,request})=>{
  test.setTimeout(90000);
  const {api,root,url,started}=await versionedTask(page,942);
  expect(started).toMatchObject({canRead:true,canComplete:false,status:'IN_PROGRESS'});
  const data=confirmation(started);
  const finish=(client,body=data)=>client.post(url+'/complete',{data:body});
  expect((await finish(api)).status()).toBe(409);
  const invalid=[undefined,original.slice(0,1),[original[0],original[0]],revised,[...original,...original],
    original.map(v=>({...v,sha:v.sha.slice(0,8)})),original.map(v=>({...v,mr:99}))];
  for(const versions of invalid)
    expect((await api.post(url+'/read',{data:{...data,versions}})).status()).toBe(409);
  expect((await api.post(url+'/read',{data:{...data,sha:original[0].sha}})).status()).toBe(409);
  const fractions=['mr','repositoryId'].map(key=>({...data,
    versions:original.map(v=>({...v,[key]:v[key]+0.5}))}));
  for(const payload of fractions)
    expect((await api.post(url+'/read',{data:payload})).status()).toBe(400);
  await readVerified(api,url,started);
  for(const payload of fractions) expect((await finish(api,payload)).status()).toBe(400);
  for(const versions of invalid)
    expect((await finish(api,{...data,versions})).status()).toBe(409);
  const account=await inviteReviewer(api,root,request,943);
  await post(request,root+'/sync');
  await get(request,url);
  await post(api,url+'/transfer',{account});
  expect((await finish(api)).status()).toBe(403);
  expect((await finish(request)).status()).toBe(409);
  const read=await get(request,url);
  expect(read).toMatchObject({canRead:true,read:false,canComplete:false});
  const accepted={...confirmation(read),versions:read.snapshots.at(-1).versions.toReversed()};
  expect((await finish(request,accepted)).status()).toBe(409);
  expect((await post(request,url+'/read',accepted)).canComplete).toBe(true);
  const done=await post(request,url+'/complete',accepted);
  expect(done).toMatchObject({completed:true,canComplete:false,status:'COMPLETED'});
  expect(done.history.at(-1)).toMatchObject({action:'完成',actor:account});
  expect(done.snapshots).toEqual(read.snapshots);
  expect((await finish(request,accepted)).status()).toBe(409);
  await request.post(state(943,21,'update'));
  await request.post(state(943,'pending','update'));
  const frozen=await get(request,url);
  expect(frozen.versionStatus).toBe('当前版本待核对');
  expect(frozen.snapshots).toEqual(done.snapshots);
  expect(frozen.history).toEqual(done.history);
  await request.post(state(943,'no-rules','update'));
  expect((await get(request,url)).snapshots).toEqual(done.snapshots);
});

test('网页拒绝旧报告，提交、审批和证据改变后须重新查看最新通过的组合',async({page})=>{
  test.setTimeout(90000);
  const {api,id,url,tests,started}=await versionedTask(page,944);
  const body=({revision,versions})=>({revision,versions,responsibilityVersion:started.responsibilityVersion});
  const finish=snapshot=>api.post(url+'/complete',{data:body(snapshot)});
  const latest=async()=> (await get(api,url)).snapshots.at(-1);
  await page.goto('/projects.html?project='+id);
  await page.locator('#taskList button').first().click();
  const button=page.getByRole('button',{name:'完成交付任务'});
  const read=page.getByRole('button',{name:'我已阅读最新完整报告'});
  const confirm=page.getByRole('button',{name:'确认完成',exact:true});
  await expect(button).toBeDisabled();
  await read.click();
  await button.click();
  await expect(page.getByRole('dialog')).toContainText(original[1].sha);
  await api.post(state(944,21,'update'));
  await confirm.click();
  await expect(page.locator('#error')).toContainText('重新确认');
  await expect(page.locator('#taskReport details[open]')).toContainText('联调测试 · 待测试');
  const missing=await latest();
  expect((await post(api,url+'/read',body(missing))).canComplete).toBe(false);
  expect((await finish(missing)).status()).toBe(409);
  await tests([retest]);
  expect((await finish({revision:missing.revision+1,versions:revised})).status()).toBe(409);
  const passing=await latest();
  expect(passing.verified).toBe(true);
  expect((await post(api,url+'/read',body(passing))).canComplete).toBe(true);
  await api.post(state(944,'pending','update'));
  expect((await finish(passing)).status()).toBe(409);
  expect((await latest()).items[1].todo).toContain('核实 MR 审批');
  await api.delete(state(944,'pending','update'));
  const approved=await latest();
  expect((await post(api,url+'/read',body(approved))).canComplete).toBe(true);
  await api.post(state(944,'artifact','revoke'));
  expect((await finish(approved)).status()).toBe(409);
  await api.delete(state(944,'artifact','revoke'));
  const restored=await latest();
  expect((await post(api,url+'/read',body(restored))).canComplete).toBe(true);
  await tests([retest,{...retest,scenario:restored.items[0].scenario,versions:undefined,sha:original[0].sha}]);
  expect((await finish(restored)).status()).toBe(409);
  await page.getByRole('button',{name:'重新核对'}).click();
  await read.click();
  await button.click();
  await confirm.click();
  await expect(page.locator('#taskReport h3')).toContainText('已完成');
  expect((await get(api,url)).history.filter(e=>e.action==='完成')).toHaveLength(1);
});

test('同一组合的失败记录失去阅读权限后仍须解决分歧，不能只凭可见的通过结果完成',async({page})=>{
  const {api,url,tests,started}=await versionedTask(page,945);
  await readVerified(api,url,started);
  const fail={...retest,versions:original,result:'fail'};
  await tests([fail]);
  const body=({revision,versions})=>({revision,versions,responsibilityVersion:started.responsibilityVersion});
  const finish=snapshot=>api.post(url+'/complete',{data:body(snapshot)});
  expect((await finish(started.snapshots[0])).status()).toBe(409);
  const conflict=(await get(api,url)).snapshots.at(-1);
  expect(conflict.items[1].integrationTest).toBe('结果矛盾');
  expect((await post(api,url+'/read',body(conflict))).canComplete).toBe(false);
  expect((await finish(conflict)).status()).toBe(409);
  await tests([]);
  const hidden=await get(api,url);
  expect(JSON.stringify(hidden)).not.toContain('note_101');
  expect(hidden.canComplete).toBe(false);
  expect(hidden.canRead).toBe(false);
  expect((await api.post(url+'/read',{data:confirmation(hidden)})).status()).toBe(409);
  expect((await finish(hidden.snapshots.at(-1))).status()).toBe(409);
  await api.post(state(945,21,'update'));
  await tests([retest]);
  await readVerified(api,url,await get(api,url));
  await api.delete(state(945,21,'update'));
  const rollback=await get(api,url);
  expect(rollback.snapshots.at(-1).verified).toBe(false);
  expect(rollback.canComplete).toBe(false);
  expect(rollback.canRead).toBe(false);
  expect((await api.post(url+'/read',{data:confirmation(rollback)})).status()).toBe(409);
});

test('确认读取后端证据期间前端又有提交，整组复验阻止旧报告完成',async({page})=>{
  const {api,url,started}=await versionedTask(page,948);
  const data=await readVerified(api,url,started);
  await api.post(state(948,'concurrent','update'));
  expect((await api.post(url+'/complete',{data})).status()).toBe(409);
  const current=await get(api,url);
  expect(current.status).toBe('IN_PROGRESS');
  expect(current.snapshots.at(-1).versions[0].sha).toBe('c'.repeat(40));
  expect(current.snapshots.at(-1).items[1].integrationTest).toBe('待测试');
});

test('确认读取后端证据期间前端撤批，提交不变也要保存撤批后的新报告',async({page})=>{
  const {api,url,started}=await versionedTask(page,949);
  const data=await readVerified(api,url,started);
  await api.post(state(949,'concurrent-review','update'));
  expect((await api.post(url+'/complete',{data})).status()).toBe(409);
  const current=await get(api,url);
  expect(current.canComplete).toBe(false);
  expect(current.snapshots.at(-1).items[0].merges[0].review).toBe('审批规则尚未满足');
});

test('漏掉通知后定期补齐新版本和补测，后台通过不等于负责人已阅',async({browser})=>{
  test.setTimeout(90000);
  const baseURL='http://127.0.0.1:18187';
  const app=startApp(18187,18174,{DELIVERY_TASK_REFRESH_MS:'1500',DELIVERY_MODEL_LIMIT:'1000'});
  const owner=await browser.newPage({baseURL}),viewer=await browser.newPage({baseURL});
  try {
    await expect.poll(async()=> (await owner.request.get('/projects.html').catch(()=>null))?.status(),{timeout:30000}).toBe(200);
    const {api,root,url,tests,started}=await versionedTask(owner,946);
    await inviteReviewer(api,root,viewer.request,947);
    for(const user of [946,947]) await api.post(state(user,21,'update'));
    const observe=async()=> (await get(viewer.request,url)).snapshots;
    await expect.poll(async()=> (await observe()).at(-1).versions,{timeout:20000}).toEqual(revised);
    await tests([retest]);
    await expect.poll(async()=> (await observe()).length,{timeout:20000}).toBe(3);
    const data={responsibilityVersion:started.responsibilityVersion,revision:3,versions:revised};
    expect((await api.post(url+'/complete',{data})).status()).toBe(409);
    expect((await get(api,url)).canComplete).toBe(false);
    expect((await post(api,url+'/read',data)).canComplete).toBe(true);
    expect((await post(api,url+'/complete',data)).completed).toBe(true);
  } finally {await stop(app);await owner.close();await viewer.close();}
});
