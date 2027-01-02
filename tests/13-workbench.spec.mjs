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
test('离任保留历史，过期转交拒绝，取消只审计一次',async({page,request})=>{
  const api=page.request;
  const {owner,id,root,task,url}=await fixture(api);
  const guest=await register(request);
  const path='/api/workbench/projects/'+id+'/responsibility';
  const read=async()=>await (await api.get(path)).json();
  await post(api,root+'/members',{account:guest.account});
  expect((await request.get(path)).status()).toBe(404);
  await post(request,root+'/accept');
  const move={account:guest.account,responsibilityVersion:task.responsibilityVersion};
  expect((await api.post(url+'/transfer',{data:move,headers:{Origin:'https://outside.invalid'}})).status()).toBe(403);
  await post(api,url+'/transfer',move);
  expect((await api.post(url+'/transfer',{data:{...move,account:owner.account}})).status()).toBe(409);
  expect((await api.delete(root+'/members/'+guest.account)).ok()).toBeTruthy();
  expect((await request.get(path)).status()).toBe(404);
  const [left]=(await read()).items;
  expect(left).toMatchObject({unassigned:true,owner:guest.account});
  await page.goto('/workbench/p/'+id);
  await expect(page.getByText('交付责任与历史',{exact:false})).toHaveCount(1);
  await page.getByRole('button',{name:'返回个人空间'}).click();
  await expect(page.getByRole('heading',{name:'工作概览'})).toBeVisible();
  await expect(page.getByText('交付责任与历史',{exact:false})).toHaveCount(0);
  await page.locator('main').getByRole('button',{name:'结算核对',exact:true}).click();
  await page.getByText('待分配 · 1').click();
  await page.getByLabel('接手成员').selectOption(owner.account);
  await page.getByRole('button',{name:'确认转交'}).click();
  await expect(page.getByText('待分配 · 0')).toBeVisible();
  for(const reason of ['\u200B\u2060\uFEFF','\u3000\u00a0'])
    expect((await api.post(url+'/cancel',{data:{reason}})).status()).toBe(400);
  const cancel=()=>api.post(url+'/cancel',{data:{reason:' 本轮暂停 '}});
  expect((await Promise.all([cancel(),cancel()])).map(r=>r.status()).sort()).toEqual([200,409]);
  const [closed]=(await read()).items;
  expect(closed).toMatchObject({owner:owner.account,state:'CANCELLED'});
  expect(closed.history.map(e=>e.action)).toEqual(['创建','转交','转交','取消']);
  expect(closed.history.at(-1).reason).toBe('本轮暂停');
});

test('旧页双标签与工作台转交交错，旧任期不能再次转交或取消',async({page,request,playwright,baseURL},info)=>{
  test.setTimeout(90000);
  const api=page.request;
  const {owner,id,root,task,url}=await fixture(api);
  const third=await playwright.request.newContext({baseURL});
  const guest=await register(request),next=await register(third);
  for(const [ctx,member] of [[request,guest],[third,next]]) {
    await post(api,root+'/members',{account:member.account});
    await post(ctx,root+'/accept');
  }
  await third.dispose();
  const tab=await page.context().newPage();
  async function open(view,account) {
    await view.goto('/projects.html?project='+id);
    await view.getByRole('button',{name:'查看交付任务'}).click();
    await view.getByLabel('接手成员').selectOption(account);
  }
  async function act(view,action,name) {
    const result=view.waitForResponse(r=>r.url().endsWith(url+'/'+action));
    await view.getByRole('button',{name,exact:true}).click();
    return (await result).status();
  }
  await open(page,guest.account);
  await open(tab,next.account);
  expect(await act(page,'transfer','转交任务')).toBe(200);
  expect(await act(tab,'transfer','转交任务')).toBe(409);
  await expect(tab.locator('#error')).toContainText('已更新');
  await tab.screenshot({path:info.outputPath('stale-transfer.png'),fullPage:true});
  const current=async()=> (await (await api.get(url)).json());
  expect((await current()).history.map(e=>e.action)).toEqual(['创建','转交']);
  await open(tab,next.account);
  await tab.getByLabel('取消原因').fill('过期取消');
  await page.goto('/workbench/p/'+id);
  await page.getByText('待分配 · 0').click();
  await page.getByLabel('接手成员').selectOption(owner.account);
  await page.getByRole('button',{name:'确认转交'}).click();
  await expect(page.getByText('已转交，接手人须重新阅读报告')).toBeVisible();
  expect(await act(tab,'cancel','取消交付任务')).toBe(409);
  const latest=await current();
  expect(latest).toMatchObject({owner:owner.account,read:false,status:'IN_PROGRESS'});
  expect(latest.history.map(e=>e.action)).toEqual(['创建','转交','转交']);
});
