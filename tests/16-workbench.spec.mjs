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
test('已加入范围、跨页和窗口隔离，查看只推进已展示空间，返回指标恢复焦点',async({page,request})=>{
  const api=page.request;
  const {root,id}=await fixture(api);
  const {id:other}=await post(api,'/api/projects',{name:'第二项目'});
  const guest=await register(request);
  await post(api,root+'/members',{account:guest.account});
  const path='/api/workbench/activity';
  const read=async(params,client=api)=>{
    const res=await client.get(path,{params});
    expect(res.status()).toBe(200);
    return res.json();
  };
  const scope={project:id,window:'week',section:'documents'};
  expect((await request.get(path,{params:scope})).status()).toBe(404);
  await post(request,root+'/accept');
  for(let i=0;i<11;i++) await post(api,root+'/documents',{filename:'交付说明'+i+'.md',text:'合成资料'});
  const result=await read(scope);
  expect(result.counts).toMatchObject({open:1,documents:11});
  expect(result.items).toHaveLength(10);
  const next={...scope,cursor:result.nextCursor};
  const second=await read(next);
  expect(new Set([...result.items,...second.items].map(i=>i.key)).size).toBe(11);
  expect((await request.get(path,{params:next})).status()).toBe(409);
  expect((await api.get(path,{params:{...next,section:'changes'}})).status()).toBe(409);
  const snapshot=await read({project:id});
  expect(snapshot.previous).toBeNull();
  expect((await read({project:id})).previous).toBeNull();
  expect((await request.post(path+'/seen',{data:snapshot.receipt})).status()).toBe(409);
  await post(api,path+'/seen',snapshot.receipt);
  expect((await read({project:id})).previous).toEqual(snapshot.asOf);
  for(const params of [{project:other},{},{project:id,window:'week'}])
    expect((await read(params)).previous).toBeNull();
  await page.goto('/workbench/p/'+id);
  await page.getByRole('button',{name:'近七天'}).click();
  const metric=page.getByRole('button',{name:'近期资料 11'});
  const main=page.locator('main');
  await main.evaluate(node=>{node.scrollTop=120});
  const position=await main.evaluate(node=>node.scrollTop);
  expect(position).toBeGreaterThan(0);
  await metric.click();
  await page.getByRole('button',{name:'下一批动态'}).click();
  await expect(page.getByRole('list',{name:'指标明细'}).getByRole('listitem')).toHaveCount(1);
  await page.getByRole('button',{name:'返回项目指标'}).click();
  await expect(metric).toBeFocused();
  expect(await main.evaluate(node=>node.scrollTop)).toBe(position);
  await expect(page.getByRole('button',{name:'近七天'})).toHaveAttribute('aria-pressed','true');
  await api.delete(root+'/members/'+guest.account);
  expect((await request.get(path,{params:scope})).status()).toBe(404);
});
test('已读失败报告仍列入需关注，阅读与风险判断独立',async({request:api})=>{
  await register(api);
  const {id}=await post(api,'/api/projects',{name:'业务核对'});
  const root='/api/projects/'+id,repo='delivery/overview-'+randomUUID().replaceAll('-','');
  await post(api,root+'/repository',{repository:repo});
  await post(api,root+'/connection',{token:'full-'+repo});
  await api.post('http://127.0.0.1:18173/delivery-stage',{params:{repo,stage:'failed'}});
  const task=await post(api,root+'/tasks',{issue:17,mr:8,environment:'production'});
  const {revision,sha}=task.snapshots.at(-1);
  await post(api,root+'/tasks/'+task.id+'/read',{responsibilityVersion:0,revision,sha});
  const result=await (await api.get('/api/workbench/activity',{params:{project:id,section:'risks'}})).json();
  expect(result.counts.risks).toBe(1);
  expect(result.items[0].key).toBe(task.id);
});
