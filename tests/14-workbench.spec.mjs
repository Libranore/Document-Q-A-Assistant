import {test,expect} from '@playwright/test';
import {randomUUID} from 'node:crypto';

async function post(api,path,data={}) {
  const response=await api.post(path,{data});
  expect(response.status(),await response.text()).toBe(200);
  return response.json();
}
const register=api=>post(api,'/api/accounts',{account:'b05-'+randomUUID(),password:'test-member'});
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
  expect((await rows()).find(i=>i.role==='confirm')).toMatchObject({priority:'P0',cycle:1});
  expect((await rows()).find(i=>i.role==='evidence')).toMatchObject({unassigned:true,closed:false});
  const toggle=async(mode,hide)=>expect((await api.fetch('http://127.0.0.1:18173/'+mode,{
    method:hide?'POST':'DELETE',params:{token:'full-'+repo}})).ok()).toBeTruthy();
  await toggle('hide-mr',true);
  const hidden=(await rows()).find(i=>i.role==='confirm');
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
  expect((await rows()).find(i=>i.role==='confirm').priority).toBe('P0');
  const failure=conflict.snapshots.at(-1).items.flatMap(i=>i.evidence).find(e=>e.url.includes('/81/'));
  await stage('explained',failure.digest);
  await api.get(url);
  expect(await assigned()).toMatchObject([{cycle:1,closed:true}]);
  await post(api,path+'/'+id+'/'+task.id,{version:2,term:0,assignee:account,due:'2027-05-01'});
  await api.get(url);
  expect(await assigned()).toMatchObject([{cycle:1,closed:true,due:'2025-02-03'}]);
  expect((await rows()).some(i=>i.role==='evidence')).toBe(false);
  const stale=(await rows()).find(i=>!i.closed && i.role==='confirm').plan;
  // Keep the original correction readable while changing the head.
  await stage('new',failure.digest);
  await api.get(url);
  const staleWrite=await api.post(path+'/'+id+'/'+task.id,{data:{...stale,due:'2030-01-01',assignee:tester.account}});
  expect(staleWrite.status()).toBe(409);
  const latest=await assigned();
  expect(JSON.stringify(latest)).not.toMatch(/delivery\/duty|证据冲突|测试失败|已核实补齐/);
  expect(latest).toMatchObject([{cycle:1,closed:true,due:'2025-02-03'}]);
  expect((await rows()).filter(i=>i.role==='evidence')).toMatchObject([{cycle:2,closed:false,due:'2027-05-01'}]);
  const confirmations=async()=> (await rows()).filter(i=>i.role==='confirm').map(i=>i.cycle).sort();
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
  const status=async()=> (await (await api.get('/api/workbench/todos')).json()).items.find(i=>i.role==='confirm');
  expect(await status()).toMatchObject({pending:true});
  await change('failed');
  const updated=await (await page.request.get(root+'/tasks/'+task.id)).json();
  expect(updated.snapshots.at(-1).revision).toBeGreaterThan(task.snapshots.at(-1).revision);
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
  await post(api,root+'/tasks',{issue:17,mr:8,environment:'production'});
  const current=async()=> (await (await api.get('/api/workbench/todos')).json()).items.find(i=>i.role==='confirm');
  expect(await current()).toMatchObject({pending:true,cycle:1});
  await stage('initial');
  const hidden=await current();
  expect(hidden).toMatchObject({pending:false,cycle:0});
  expect(hidden.status).toContain('未知');
})
