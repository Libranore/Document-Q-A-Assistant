import {test,expect} from '@playwright/test';
import {randomUUID} from 'node:crypto';

async function post(api,path,data={}) {
  const response=await api.post(path,{data});
  expect(response.status(),await response.text()).toBe(200);
  return response.json();
}
const register=api=>post(api,'/api/accounts',{account:'b05-'+randomUUID(),password:'test-member'});
const confirmation=async(api,id,task)=>{
  const response=await api.get('/api/workbench/todos/'+id+'/'+task);
  expect(response.status(),await response.text()).toBe(200);
  return response.json();
};
async function fixture(api) {
  const owner=await register(api);
  const {id}=await post(api,'/api/projects',{name:'结算核对'});
  const root='/api/projects/'+id;
  await post(api,root+'/repository',{repository:'team/pay'});
  await post(api,root+'/connection',{token:'task-'+randomUUID()});
  const task=await post(api,root+'/tasks',{issue:51,mr:1,environment:'production'});
  return {owner,id,root,task,url:root+'/tasks/'+task.id};
}
test('同项多职责按本人显示，补证必须明确指派，失权和转交更新归属',async({page,request})=>{
  const api=page.request;
  const {owner,id,root,task,url}=await fixture(api);
  const guest=await register(request);
  const path='/api/workbench/todos';
  const assign=path+'/'+id+'/'+task.id;
  const read=async(client,params={})=>{
    const response=await client.get(path,{params});
    expect(response.status()).toBe(200);
    return response.json();
  };
  await post(api,root+'/members',{account:guest.account});
  expect((await read(request)).items).toEqual([]);
  const duties=await read(api);
  expect(duties.items.find(t=>t.role==='confirm')).toMatchObject({account:owner.account,overdue:false});
  const plan={assignee:guest.account,due:'2020-01-01',version:0,term:task.responsibilityVersion};
  expect((await api.post(assign,{data:plan})).status()).toBe(400);
  await post(request,root+'/accept');
  expect((await read(request)).items).toEqual([]);
  await post(api,assign,plan);
  expect((await api.post(assign,{data:plan})).status()).toBe(409);
  expect((await read(request,{filter:'overdue',project:id})).items).toMatchObject([{role:'evidence',overdue:true,account:guest.account}]);
  expect((await request.post(assign,{data:{...plan,version:1}})).status()).toBe(403);
  await post(api,assign,{...plan,version:1,assignee:owner.account});
  expect((await read(api)).items.map(t=>t.role).sort()).toEqual(['confirm','evidence']);
  expect((await read(request)).items).toEqual([]);
  await page.goto('/workbench/');
  await page.getByLabel('待办来源').selectOption('evidence');
  await expect(page.getByRole('button',{name:/补证 · /})).toHaveCount(1);
  const trigger=page.getByRole('button',{name:'核对本项交付'});
  await trigger.click();
  await expect(page.getByRole('dialog',{name:'交付依据'})).toContainText(task.id.slice(0,8));
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await expect(page.getByLabel('待办来源')).toHaveValue('evidence');
  await post(api,url+'/transfer',{account:guest.account});
  expect((await read(request)).items.map(t=>t.role)).toEqual(['confirm']);
  expect((await read(api)).items.map(t=>t.role)).toEqual(['evidence']);
  await api.delete(root+'/members/'+guest.account);
  expect((await read(request)).items).toEqual([]);
  expect((await read(api)).items.some(t=>t.unassigned && t.role==='confirm')).toBe(true);
  await post(api,url+'/cancel',{reason:'不再发布'});
  expect((await read(api,{filter:'overdue'})).count).toBe(0);
  expect((await read(api,{filter:'completed'})).items.some(t=>t.role==='evidence')).toBe(true);
});
import {execFileSync} from 'node:child_process';
test('按上海日界、准确时刻和首条命中规则判定 P0–P3',async({},info)=>{
  const output=info.outputPath('examples');
  execFileSync('javac',['-encoding','UTF-8','-d',output,'tests/PriorityExamples.java',
    'src/main/java/local/workspace/delivery/TodoPriority.java']);
  execFileSync('java',['-cp',output,'local.workspace.delivery.PriorityExamples']);
});
test('失败保持 P0，阅读不关闭，核实消除才完成补证，新提交开新周期',async({request:api,page})=>{
  const account=(await register(api)).account;
  test.setTimeout(90000);
  const {id}=await post(api,'/api/projects',{name:'发布核对'});
  const root='/api/projects/'+id,repo='delivery/duty-'+randomUUID().replaceAll('-','');
  await post(api,root+'/repository',{repository:repo});
  await post(api,root+'/connection',{token:'full-'+repo});
  const stage=async(stage,corrects='')=>{
    expect((await api.post('http://127.0.0.1:18173/delivery-stage',{params:{repo,stage,corrects}})).ok()).toBeTruthy();
  };
  await stage('failed');
  const task=await post(api,root+'/tasks',{issue:17,mr:8,environment:'production'});
  const path='/api/workbench/todos',url=root+'/tasks/'+task.id;
  const rows=async()=> (await (await api.get(path)).json()).items;
  const verified=async()=> (await confirmation(api,id,task.id)).items;
  expect((await rows()).find(i=>i.role==='confirm')).toMatchObject({priority:'P2',cycle:0,pending:false});
  expect((await verified())[0]).toMatchObject({priority:'P0',cycle:1});
  expect((await rows()).find(i=>i.role==='evidence')).toMatchObject({unassigned:true,closed:false});
  const toggle=async(mode,hide)=>expect((await api.fetch('http://127.0.0.1:18173/'+mode,{
    method:hide?'POST':'DELETE',params:{token:'full-'+repo}})).ok()).toBeTruthy();
  await toggle('hide-mr',true);
  const hidden=(await verified())[0];
  expect(hidden).toMatchObject({priority:'P2',cycle:0,pending:false});
  expect(hidden.status).toContain('未知');
  expect(hidden.reason).not.toMatch(/失败|冲突/);
  await toggle('hide-mr',false);
  await post(api,path+'/'+id+'/'+task.id,{version:0,term:0,assignee:account});
  const tester=await register(page.request);
  await post(api,root+'/members',{account:tester.account});
  await post(page.request,root+'/accept');
  const assigned=async()=> (await (await page.request.get(path)).json()).items;
  const {revision,sha}=task.snapshots.at(-1);
  await post(api,url+'/read',{responsibilityVersion:0,revision,sha});
  expect((await rows()).filter(i=>!i.closed)).toHaveLength(2);
  await post(api,path+'/'+id+'/'+task.id,{version:1,term:0,assignee:tester.account,due:"2025-02-03"});
  expect(await assigned()).toMatchObject([{cycle:1,closed:false,role:'evidence'}]);
  await stage('conflict');
  const conflict=await (await api.get(url)).json();
  expect((await verified())[0]).toMatchObject({priority:'P0',status:'证据冲突'});
  const failure=conflict.snapshots.at(-1).items.flatMap(i=>i.evidence).find(e=>e.url.includes('/81/'));
  await stage('explained',failure.digest);
  await api.get(url);
  expect(await assigned()).toMatchObject([{cycle:1,closed:true}]);
  await post(api,path+'/'+id+'/'+task.id,{version:2,term:0,assignee:account,due:'2027-05-01'});
  await api.get(url);
  expect(await assigned()).toMatchObject([{cycle:1,closed:true,due:'2025-02-03'}]);
  expect((await rows()).some(i=>i.role==='evidence')).toBe(false);
  expect((await verified())[0].cycle).toBe(1);
  const stale=(await rows()).find(i=>!i.closed && i.role==='confirm').plan;
  // Keep the original correction readable while changing the head.
  await stage('new',failure.digest);
  await api.get(url);
  expect((await rows()).find(i=>i.role==='confirm')).toMatchObject({cycle:0,pending:false});
  const staleWrite=await api.post(path+'/'+id+'/'+task.id,{data:{...stale,due:'2030-01-01',assignee:tester.account}});
  expect(staleWrite.status()).toBe(409);
  const latest=await assigned();
  expect(JSON.stringify(latest)).not.toMatch(/delivery\/duty|证据冲突|测试失败|已核实补齐/);
  expect(latest).toMatchObject([{cycle:1,closed:true,due:'2025-02-03'}]);
  expect((await rows()).filter(i=>i.role==='evidence')).toMatchObject([{cycle:2,closed:false,due:'2027-05-01'}]);
  const confirmations=async()=> (await verified()).map(i=>i.cycle).sort();
  expect(await confirmations()).toEqual([1,2]);
  await toggle('hide-mr',true);
  expect((await api.get(url)).ok()).toBeTruthy();
  expect(await confirmations()).toEqual([0]);
  await toggle('hide-mr',false);
  expect(await confirmations()).toEqual([0]);
  expect((await api.get(url)).ok()).toBeTruthy();
  expect(await confirmations()).toEqual([1,2]);
  expect((await api.delete(root+'/connection')).ok()).toBeTruthy();
  await post(api,root+'/connection',{token:'full-'+repo});
  expect(await confirmations()).toEqual([0]);
  expect((await api.get(url)).ok()).toBeTruthy();
  expect(await confirmations()).toEqual([1,2]);
  await stage('new'); // The historical correction no longer matches its recorded digest.
  expect(await confirmations()).toEqual([2]);
  await toggle('offline',true);
  expect(await confirmations()).toEqual([0]);
  await toggle('offline',false);
});
test('其他成员补录同一提交的新修订使原待确认失效',async({request:api,page})=>{
  await register(api);
  const {id}=await post(api,'/api/projects',{name:'补录复核'});
  const root='/api/projects/'+id,repo='delivery/recheck-'+randomUUID().replaceAll('-','');
  await post(api,root+'/repository',{repository:repo});
  await post(api,root+'/connection',{token:'full-'+repo});
  const guest=await register(page.request);
  await post(api,root+'/members',{account:guest.account});
  await post(page.request,root+'/accept');
  await post(page.request,root+'/connection',{token:'full-'+randomUUID()});
  const change=stage=>api.post('http://127.0.0.1:18173/delivery-stage',{params:{repo,stage}});
  await change('passed');
  const task=await post(api,root+'/tasks',{issue:17,mr:8,environment:'production'});
  const status=async()=> (await confirmation(api,id,task.id)).items[0];
  expect(await status()).toMatchObject({pending:true});
  await change('failed');
  const updated=await (await page.request.get(root+'/tasks/'+task.id)).json();
  expect(updated.snapshots.at(-1).revision).toBeGreaterThan(task.snapshots.at(-1).revision);
  expect((await (await api.get('/api/workbench/todos?filter=pending')).json()).items).toEqual([]);
  expect(await status()).toMatchObject({pending:false});
});

test('提交未变但通过依据已不可读时，待办不能沿用待正式确认结论',async({request:api})=>{
  await register(api);
  const {id}=await post(api,'/api/projects',{name:'复验手工测试'});
  const root='/api/projects/'+id,repo='delivery/duty-'+randomUUID().replaceAll('-','');
  await post(api,root+'/repository',{repository:repo});
  await post(api,root+'/connection',{token:'full-'+repo});
  const stage=async stage=>expect((await api.post('http://127.0.0.1:18173/delivery-stage',{params:{repo,stage}})).ok()).toBeTruthy();
  await stage('alternative');
  const task=await post(api,root+'/tasks',{issue:17,mr:8,environment:'production'});
  const current=async()=> (await confirmation(api,id,task.id)).items[0];
  expect(await current()).toMatchObject({pending:true,cycle:1});
  await stage('initial');
  const hidden=await current();
  expect(hidden).toMatchObject({pending:false,cycle:0});
  expect(hidden.status).toContain('未知');
})

// Keep load fixtures and their scheduled synchronizations out of the shared team database.
import {startApp,stop} from './runtime-app.mjs';
import {startRedis} from './redis-server.mjs';
const isolated=test.extend({
  duties:async({playwright},use)=>{
    const redis=startRedis(18771);
    const app=startApp(18770,18771,{
      DELIVERY_JDBC_URL:'jdbc:h2:mem:duties;MODE=PostgreSQL;DB_CLOSE_DELAY=-1',
      DELIVERY_SYNC_PERIOD_MS:'3600000',DELIVERY_MODEL_LIMIT:'1000',
    });
    const api=await playwright.request.newContext({baseURL:'http://127.0.0.1:18770'});
    try {
      await expect.poll(async()=> (await api.get('/projects.html').catch(()=>null))?.status(),
        {timeout:25000}).toBe(200);
      await use(api);
    } finally {
      await api.dispose();
      await stop(app);
      await stop(redis);
    }
  }
});

async function reviewFixture(api,stage,prefix='duty-') {
  const login=await register(api);
  const {id}=await post(api,'/api/projects',{name:'单项核实'});
  const git='http://127.0.0.1:18173',repo='delivery/'+prefix+randomUUID().replaceAll('-','');
  const root='/api/projects/'+id,token='full-'+repo;
  await post(api,root+'/repository',{repository:repo});
  await post(api,root+'/connection',{token});
  await api.post(git+'/delivery-stage',{params:{repo,stage}});
  const task=await post(api,root+'/tasks',{issue:17,mr:8,environment:'production'});
  const control=(mode,method)=>api.fetch(git+'/'+mode,{method,params:{token}});
  return {login,id,root,task,control,stageTo:stage=>api.post(git+'/delivery-stage',{params:{repo,stage}}),detail:()=>confirmation(api,id,task.id)};
}

for(const [title,stage,filter,priority] of [
  ['已核实的确认职责可组合筛选，撤权复核后消失 P0','failed',{priority:'P0'},'P0'],
  ['已核实的确认职责可组合筛选，撤权复核后消失 待确认','passed',{filter:'pending'},'P1']
]) {
  isolated(title,async({duties:api,playwright})=>{
    test.setTimeout(60000);
    const {login,id,root,task,control,detail}=await reviewFixture(api,stage);
    const list=async(params={},expectedReads=0)=>{
      await control('duty-reads','PUT');
      const response=await api.get('/api/workbench/todos',{params:{project:id,source:'confirm',...params}});
      expect(response.status()).toBe(200);
      expect(await (await control('duty-reads','DELETE')).json()).toEqual({reads:expectedReads});
      return response.json();
    };
    expect((await list(filter)).count).toBe(0);
    const expected={task:task.id,priority,pending:stage==='passed',cycle:1};
    expect((await detail()).items).toMatchObject([expected]);
    expect((await list(filter,1)).items).toMatchObject([expected]);
    const other=await playwright.request.newContext({baseURL:'http://127.0.0.1:18770'});
    try {
      await post(other,'/api/account-session',{account:login.account,password:'test-member'});
      const separate=await other.get('/api/workbench/todos',{params:filter});
      expect(separate.status()).toBe(200);
      expect((await separate.json()).items).toEqual([]);
    } finally {await other.dispose()}
    expect((await list({},1)).items).toMatchObject([expected]);
    await control('hide-mr','POST');
    try {
      // Direct list refresh must revoke the proof before any explicit detail check.
      expect(await list(filter,1)).toMatchObject({items:[],count:0,coverage:'partial'});
      const unknown=(await list()).items[0];
      expect(unknown).toMatchObject({cycle:0,priority:'P2',pending:false});
      expect(unknown.reason).not.toMatch(/失败|冲突|正式确认/);
    } finally {await control('hide-mr','DELETE')}
    expect((await list(filter)).count).toBe(0);
    expect((await detail()).items).toMatchObject([expected]);
    expect((await list(filter,1)).count).toBe(1);
    await control('hide-mr','POST');
    try {
      expect((await detail()).items[0]).toMatchObject({cycle:0,pending:false});
      expect((await list(filter)).count).toBe(0);
    } finally {await control('hide-mr','DELETE')}
    expect((await detail()).items).toMatchObject([expected]);
    expect((await api.delete(root+'/connection')).ok()).toBeTruthy();
    expect((await list(filter)).count).toBe(0);
  });
}

isolated('同仓多个 Issue 和 MR 各批查一次，受限来源不影响独立职责',async({duties:api})=>{
  test.setTimeout(60000);
  const {id,root,control,detail}=await reviewFixture(api,'failed','duty-batch-');
  const other=await post(api,root+'/tasks',{issue:18,mr:9,environment:'production'});
  const list=async()=>{
    const counters=['duty-reads','duty-merges','duty-artifacts'];
    for(const key of counters) await control(key,'PUT');
    const page=await api.get('/api/workbench/todos',{params:{project:id,priority:'P0',source:'confirm'}});
    expect(page.status()).toBe(200);
    for(const key of counters) expect(await (await control(key,'DELETE')).json(),key).toEqual({reads:1});
    return (await page.json()).items;
  };
  for(const mode of ['hide-mr','hide-issue']) {
    expect((await detail()).items[0].priority).toBe('P0');
    expect((await confirmation(api,id,other.id)).items[0].priority).toBe('P0');
    expect(await list()).toHaveLength(2);
    await control(mode,'POST');
    try {expect(await list()).toMatchObject([{task:other.id}])}
    finally {await control(mode,'DELETE')}
    expect(await list()).toMatchObject([{task:other.id}]);
  }
});

isolated('审批依据单独失权或 MR 换提交时列表不复用旧确认',async({duties:api})=>{
  test.setTimeout(60000);
  for(const mode of ['rules','sha']) {
    const {id,control,detail,stageTo}=await reviewFixture(api,'passed');
    const count=async()=> (await (await api.get('/api/workbench/todos',{params:{project:id,filter:'pending'}})).json()).count;
    expect((await detail()).items[0].pending).toBe(true);
    expect(await count()).toBe(1);
    if(mode==='rules') await control('hide-rules','POST');
    else await stageTo('new');
    expect(await count()).toBe(0);
    expect((await detail()).items[0].pending).toBe(false);
    expect(await count()).toBe(0);
  }
});

isolated('仅 CI 工件撤权或删除失败记录时直接刷新列表即撤销 P0',async({duties:api})=>{
  test.setTimeout(60000);
  const {id,detail,stageTo}=await reviewFixture(api,'failed');
  const list=async()=> (await (await api.get('/api/workbench/todos',{params:{project:id,source:'confirm'}})).json()).items;
  for(const stage of ['hidden-artifact','removed-result']) {
    expect((await detail()).items[0].priority).toBe('P0');
    expect(await list()).toMatchObject([{cycle:1,priority:'P0'}]);
    await stageTo(stage);
    expect(await list()).toMatchObject([{cycle:0,priority:'P2',pending:false}]);
    await stageTo('failed');
    expect(await list()).toMatchObject([{cycle:0,priority:'P2'}]);
  }
});

isolated('刷新摘要期间遮蔽确认结论，MR 撤权后不再出现优先级和原因',async({duties:api,browser})=>{
  test.setTimeout(60000);
  const {control,detail}=await reviewFixture(api,'failed');
  const page=await browser.newPage({storageState:await api.storageState()});
  let release;
  const held=new Promise(resolve=>{release=resolve});
  try {
    await page.goto('http://127.0.0.1:18770/workbench/');
    await page.getByRole('button',{name:/确认 · 单项核实/}).click();
    await page.getByRole('button',{name:'核对本项交付'}).click();
    const dialog=page.getByRole('dialog');
    await expect(dialog).toContainText('核实优先级 P0 · 交付测试失败');
    await page.route('**/todos/*/*',route=>route.fulfill({status:503}),{times:1});
    await dialog.getByRole('button',{name:'刷新摘要'}).click();
    await expect(dialog).toContainText('确认依据尚未核实');
    await expect(dialog).not.toContainText(/核实优先级|交付测试失败/);
    await dialog.getByRole('button',{name:'刷新摘要'}).click();
    await expect(dialog).toContainText('核实优先级 P0 · 交付测试失败');
    await control('hide-mr','POST');
    expect((await detail()).items[0].cycle).toBe(0);
    await expect(dialog).toContainText('确认依据尚未核实',{timeout:10000});
    await expect(dialog).not.toContainText(/核实优先级|交付测试失败/);
    await page.route('**/summary',async route=>{await held; await route.continue()});
    await dialog.getByRole('button',{name:'刷新摘要'}).click();
    await expect(dialog).toContainText('正在读取摘要');
    await expect(dialog).not.toContainText(/核实优先级|交付测试失败/);
    release();
    await expect(dialog).toContainText('确认依据尚未核实');
    await expect(dialog).not.toContainText(/核实优先级|交付测试失败/);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button',{name:/确认 · 单项核实/})).toContainText('P2');
    await page.getByLabel('待办优先级').selectOption('P0');
    await expect(page.getByText('部分来源待核实',{exact:false})).toBeVisible();
  } finally {release();await page.close();await control('hide-mr','DELETE')}
});

test('开发代理允许单项核对 GET 和同源安排 POST，拒绝越界访问',async()=>{
  execFileSync(process.execPath,['tests/todo-proxy.mjs'],{windowsHide:true});
});

isolated('未核实的同源待办列表与翻页只读本地，已核实来源合并复查，慢来源仅保留本地职责',async({duties:api,browser})=>{
  test.setTimeout(240000);
  await register(api);
  const {id}=await post(api,'/api/projects',{name:'待办复核范围'});
  const repo='delivery/duty-'+randomUUID().replaceAll('-','');
  const root='/api/projects/'+id, token='full-'+repo, git='http://127.0.0.1:18173';
  await post(api,root+'/repository',{repository:repo});
  await post(api,root+'/connection',{token});
  await api.post(git+'/delivery-stage',{params:{repo,stage:'failed'}});
  const add=()=>post(api,root+'/tasks',{issue:17,mr:8,environment:'production'});
  const control=(mode,method)=>api.fetch(git+'/'+mode,{method,params:{token}});
  const list=async(params={})=>{
    await control('duty-reads','PUT');
    const start=Date.now();
    const response=await api.get('/api/workbench/todos',{params:{project:id,...params}});
    const ms=Date.now()-start;
    const {reads}=await (await control('duty-reads','DELETE')).json();
    expect(response.status(),await response.text()).toBe(200);
    const page=await response.json();
    console.log({params:Object.keys(params),reads,ms,count:page.count});
    return {...page,reads,ms};
  };
  const task=await add();
  const detail=async()=>{
    await control('duty-reads','PUT');
    const start=Date.now();
    const page=await confirmation(api,id,task.id);
    const {reads}=await (await control('duty-reads','DELETE')).json();
    expect(reads).toBe(1);
    return {...page,ms:Date.now()-start};
  };
  const one=await list({source:'confirm'});
  expect(one.reads).toBe(0);
  expect(one.items[0]).toMatchObject({priority:'P2',cycle:0,pending:false});
  await add();
  const pair=await list({source:'confirm'});
  expect(pair.count).toBe(2);
  expect(pair.reads).toBe(one.reads);
  // Each failure creates both a confirmation and an unassigned evidence duty.
  for(let i=2;i<16;i+=2) await Promise.all([add(),add()]);
  const page=await list();
  expect(page.count).toBe(32);
  expect(page.items).toHaveLength(30);
  expect(page.items.every(row=>row.priority==='P2' && !row.pending)).toBe(true);
  expect(page.reads).toBe(one.reads);
  const more=await list({cursor:page.nextCursor});
  expect(more.items).toHaveLength(2);
  expect(more.reads).toBe(one.reads);
  expect(more.items.every(row=>row.priority==='P2')).toBe(true);
  expect([...page.items,...more.items].filter(row=>row.role==='confirm' && row.cycle===0)).toHaveLength(16);
  expect(new Set([...page.items,...more.items].map(row=>row.task+'/'+row.role)).size).toBe(32);
  expect((await list({source:'evidence'})).reads).toBe(0);
  expect((await list({filter:'completed'})).reads).toBe(0);
  expect((await detail()).items[0]).toMatchObject({priority:'P0',cycle:1});
  const ranked=await list();
  expect(ranked.reads).toBe(1);
  expect(ranked.items[0]).toMatchObject({task:task.id,priority:'P0',cycle:1});
  const another=page.items.find(i=>i.role==='confirm' && i.task!==task.id);
  expect((await confirmation(api,id,another.task)).items[0].priority).toBe('P0');
  await control('duty-merges','PUT');
  const shared=await list();
  expect(await (await control('duty-merges','DELETE')).json()).toEqual({reads:1});
  expect(shared.reads).toBe(1);
  expect(shared.items.filter(i=>i.priority==='P0')).toHaveLength(2);
  await control('hide-mr','POST');
  try {
    expect((await list({priority:'P0'})).count).toBe(0);
    const hidden=await detail();
    expect(hidden.items.every(row=>row.cycle===0 && row.priority==='P2')).toBe(true);
    expect(hidden.coverage).toBe('partial');
  } finally {await control('hide-mr','DELETE')}
  const preview=await browser.newPage({storageState:await api.storageState()});
  try {
    const conflicts=[];
    preview.on('response',r=>{if(r.url().includes('/todos?') && r.status()===409) conflicts.push(r.url())});
    await preview.goto('http://127.0.0.1:18770/workbench/');
    await preview.getByRole('button',{name:'更多待办'}).click();
    await preview.getByRole('button',{name:/确认 · 待办复核范围/}).click();
    await preview.getByRole('button',{name:'核对本项交付'}).click();
    await expect(preview.getByRole('dialog')).toContainText('核实优先级 P0');
    await preview.keyboard.press('Escape');
    await expect(preview.getByRole('button',{name:'首批待办'})).toHaveCount(0);
    await expect(preview.getByRole('button',{name:/P0 确认 · 待办复核范围/})).toHaveCount(1);
    expect(conflicts).toEqual([]);
  } finally {await preview.close()}
  await control('hold-task-tool','PUT');
  try {
    const slow=await detail();
    expect(slow.ms).toBeLessThan(5000);
    expect(slow.items.every(row=>row.cycle===0 && !row.pending)).toBe(true);
    expect(slow.coverage).toBe('partial');
  } finally {await control('hold-task-tool','DELETE')}
  expect((await detail()).items[0].priority).toBe('P0');
  expect((await list({source:'confirm'})).reads).toBe(1);
});

isolated('三个独立仓库连续刷新两次待办不读取远端 Issue',async({duties:api,browser})=>{
  test.setTimeout(60000);
  await register(api);
  const git='http://127.0.0.1:18173';
  const counters=[];
  for(const name of ['甲','乙','丙']) {
    const {id}=await post(api,'/api/projects',{name:'项目'+name});
    const repo='delivery/duty-'+randomUUID().replaceAll('-','');
    const root='/api/projects/'+id, token='full-'+repo;
    await post(api,root+'/repository',{repository:repo});
    await post(api,root+'/connection',{token});
    await api.post(git+'/delivery-stage',{params:{repo,stage:'failed'}});
    await post(api,root+'/tasks',{issue:17,mr:8,environment:'production'});
    counters.push(method=>api.fetch(git+'/duty-reads',{method,params:{token}}));
  }
  for(const counter of counters) await counter('PUT');
  for(let i=0;i<2;i++) {
    const page=await (await api.get('/api/workbench/todos?source=confirm')).json();
    expect(page.items).toHaveLength(3);
    expect(page.coverage).toBe('partial');
    expect(page.items.every(item=>item.cycle===0 && !item.pending && item.status.includes('未知'))).toBe(true);
  }
  const reads=await Promise.all(counters.map(async counter=>(await (await counter('DELETE')).json()).reads));
  expect(reads).toEqual([0,0,0]);
  const page=await browser.newPage({storageState:await api.storageState()});
  try {
    const checks=[];
    page.on('request',req=>{
      if(new URL(req.url()).pathname.startsWith('/api/workbench/todos/')) checks.push(req.url());
    });
    await page.goto('http://127.0.0.1:18770/workbench/');
    await page.getByLabel('待办来源').selectOption('confirm');
    await expect(page.getByRole('button',{name:/确认 · 项目/})).toHaveCount(3);
    await page.getByLabel('待办优先级').selectOption('P0');
    await page.getByRole('button',{name:'查看确认职责，逐项核实'}).click();
    await expect(page.getByRole('button',{name:/确认 · 项目/})).toHaveCount(3);
    expect(checks).toEqual([]);
    await page.getByRole('button',{name:'核对本项交付'}).click();
    await expect(page.getByRole('dialog')).toContainText('核实优先级 P0');
    expect(checks).toHaveLength(1);
    await page.keyboard.press('Escape');
    await page.getByLabel('待办优先级').selectOption('P0');
    await expect(page.getByRole('button',{name:/P0 确认 · 项目/})).toHaveCount(1);
    expect(checks).toHaveLength(1);
  } finally {await page.close()}
});

isolated('其他项目慢核权不覆盖已核实的高优先级职责',async({duties:api})=>{
  test.setTimeout(60000);
  await register(api);
  const git='http://127.0.0.1:18173';
  const projects=[];
  for(const name of ['项目甲','项目乙']) {
    const {id}=await post(api,'/api/projects',{name});
    const repo='delivery/duty-'+randomUUID().replaceAll('-','');
    const root='/api/projects/'+id, token='full-'+repo;
    await post(api,root+'/repository',{repository:repo});
    await post(api,root+'/connection',{token});
    await api.post(git+'/delivery-stage',{params:{repo,stage:'failed'}});
    const task=await post(api,root+'/tasks',{issue:17,mr:8,environment:'production'});
    projects.push({id,token,task:task.id});
  }
  const [fast,slow]=projects.sort((a,b)=>a.id.localeCompare(b.id));
  const hold=method=>api.fetch(git+'/hold-task-tool',{method,params:{token:slow.token}});
  await hold('PUT');
  try {
    const page=await (await api.get('/api/workbench/todos?source=confirm')).json();
    expect(page.coverage).toBe('partial');
    expect(page.items).toHaveLength(2);
    expect(page.items.every(row=>row.cycle===0 && row.priority==='P2')).toBe(true);
    expect((await confirmation(api,slow.id,slow.task)).items).toMatchObject([{project:slow.id,cycle:0,priority:'P2'}]);
    expect((await confirmation(api,fast.id,fast.task)).items).toMatchObject([{project:fast.id,cycle:1,priority:'P0'}]);
  } finally {await hold('DELETE')}
});

test('待办不消耗一次性续期资格，限制不同来源的总请求数',async({},info)=>{
  test.setTimeout(60000);
  const {resolve,delimiter}=await import('node:path');
  const jar=resolve(process.env.MANUAL_TEST_JAR || 'target/manual-workspace-0.1.0.jar');
  const run=(cmd,...args)=>execFileSync(cmd,args,{cwd:info.outputDir,encoding:'utf8',windowsHide:true});
  info.outputPath('BOOT-INF');
  run('jar','xf',jar,'BOOT-INF/classes','BOOT-INF/lib');
  const cp=['.','BOOT-INF/classes','BOOT-INF/lib/*'].join(delimiter);
  run('javac','-proc:none','-encoding','UTF-8','-cp',cp,'-d','.',resolve('tests/TodoReadExamples.java'));
  const result=run('java','-cp',cp,'local.workspace.delivery.TodoReadExamples');
  expect(result).toContain('rotations=1 boundedReads=');
});
