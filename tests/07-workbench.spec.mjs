import {test,expect} from '@playwright/test';
import {randomUUID} from 'node:crypto';
import {startApp,stop} from './runtime-app.mjs';

// Keep periodic reconciliation outside the measurement of reads and explicit retries.
test.use({baseURL:'http://127.0.0.1:18257'});
let app;
test.beforeAll(async({request})=>{
  test.setTimeout(60000);
  app=startApp(18257,18174,{DELIVERY_SYNC_PERIOD_MS:'600000'});
  await expect.poll(async()=> (await request.get('/projects.html').catch(()=>null))?.status(),{timeout:45000}).toBe(200);
});
test.afterAll(async()=>{if(app) await stop(app)});

const control=(user,repo,mode)=>'http://127.0.0.1:18173/source-state?user='+user+'&repo='+repo+'&mode='+mode;
async function post(api,url,data={}) {
  const response=await api.post(url,{data});
  expect(response.status(),await response.text()).toBe(200);
  return response.json();
}
async function setup(api,user) {
  const account='wb-'+randomUUID();
  await post(api,'/api/accounts',{account,password:'source-test'});
  const {id}=await post(api,'/api/projects',{name:'结算服务'});
  await post(api,'/api/gitlab/token',{token:'pat-'+user});
  const root='/api/projects/'+id;
  return {id,root,url:root+'/repository-coverage'};
}
async function read(api,url) {
  const response=await api.get(url);
  expect(response.status()).toBe(200);
  expect(response.headers()['cache-control']).toContain('no-store');
  return response.json();
}
const command=({instance,revision},...repositoryIds)=>({instance,revision,repositoryIds});

test('同步覆盖按本人核权，刷新不抓取，部分失败保留成功时点，撤权和解绑后不可沿用旧选择',async({page,request})=>{
  test.setTimeout(90000);
  const api=page.request;
  const {root,url}=await setup(api,932);
  const view=await read(api,url+'/choices');
  expect(view.choices.map(row=>row.id)).toContain('31');
  expect((await api.post(url+'/associate',{data:{...command(view,'31'),instance:'https://other.invalid'}})).status()).toBe(409);
  expect((await api.get(url,{headers:{'X-Session-Generation':'stale'}})).status()).toBe(409);
  expect((await api.post(url+'/associate',{headers:{Origin:'https://other.invalid'},data:command(view,'31')})).status()).toBe(403);
  await post(api,url+'/associate',command(view,'31','21'));
  for(let i=0;i<2;i++) {
    const snapshot=await read(api,url);
    expect(snapshot.repositories.map(r=>r.lastSuccess)).toEqual([null,null]);
  }
  await post(api,url+'/sync',command(view));
  const before=await read(api,url);
  expect(before.repositories.every(r=>r.connected && Date.parse(r.lastSuccess)>0)).toBe(true);
  const last=before.repositories.find(r=>r.id==='21').lastSuccess;
  const account='guest-'+randomUUID();
  await post(request,'/api/accounts',{account,password:'reader-test'});
  await post(api,root+'/members',{account});
  expect((await request.get(url)).status()).toBe(404);
  await post(request,root+'/accept');
  expect((await read(request,url)).repositories).toEqual([]);
  await post(request,'/api/gitlab/token',{token:'pat-939'});
  await request.post(control(939,21,'revoke'));
  const guest=await read(request,url);
  expect(guest.repositories.map(r=>r.path)).toEqual(['team/frontend']);
  expect(JSON.stringify(guest)).not.toContain('team/pay');
  expect((await request.get(url+'/choices')).status()).toBe(403);
  for(const action of ['associate','detach'])
    expect((await request.post(url+'/'+action,{data:command(guest,'31')})).status()).toBe(403);
  await post(request,url+'/sync',command(guest));
  const guestResult=await read(request,url);
  expect(guestResult.repositories[0].connected).toBe(true);
  expect(guestResult.partial).toBe(false);
  await api.post(control(932,21,'fail'));
  await post(api,url+'/sync',command(view));
  const failed=await read(api,url);
  expect(failed.repositories.find(r=>r.id==='21')).toMatchObject({connected:false,failed:true,lastSuccess:last});
  expect(failed.partial).toBe(true);
  await api.delete(control(932,21,'fail'));
  await post(api,url+'/detach',command(view,'31'));
  await post(api,url+'/sync',command(view));
  expect((await read(api,url)).repositories).toMatchObject([{id:'21',connected:true}]);
  await api.post(control(932,21,'revoke'));
  expect((await read(api,url)).repositories).toEqual([]);
  await api.delete('/api/gitlab');
  expect((await api.post(url+'/associate',{data:command(view,'31')})).status()).toBe(409);
});

test('项目概览管理真实仓库，修正改名、移除首仓、撤权清理和窄屏键盘操作',async({page},info)=>{
  test.setTimeout(90000);
  const api=page.request;
  const {id,url}=await setup(api,963);
  await page.goto('/workbench/p/'+id);
  const trigger=page.getByRole('button',{name:'仓库与同步'});
  await trigger.click();
  const dialog=page.getByRole('dialog');
  await dialog.getByRole('button',{name:'关联仓库'}).click();
  await dialog.getByRole('checkbox',{name:/team\/frontend/}).check();
  await dialog.getByRole('checkbox',{name:/team\/pay/}).check();
  await dialog.getByRole('button',{name:'确认关联'}).click();
  await expect(dialog.getByText('等待首次同步')).toHaveCount(2);
  await api.post(control(963,21,'fail'));
  await dialog.getByRole('button',{name:'立即同步'}).click();
  await expect(dialog.getByText('同步失败')).toBeVisible();
  const offline='http://127.0.0.1:18173/offline?token=pat-963';
  await api.post(offline);
  try {
    expect(await read(api,url)).toMatchObject({repositories:[],partial:true});
  } finally {
    await api.delete(offline);
  }
  expect((await read(api,url)).repositories.find(r=>r.id==='21').failed).toBe(true);
  await api.delete(control(963,21,'fail'));
  await page.reload();
  await trigger.click();
  await dialog.getByRole('button',{name:'重试同步'}).click({timeout:7000});
  await expect(dialog.getByText(/最近成功/)).toHaveCount(2);
  await page.screenshot({path:info.outputPath('coverage.png')});
  await api.post(control(963,'rename','update'));
  await dialog.getByRole('button',{name:'刷新状态'}).click();
  await expect(dialog).not.toContainText('team/frontend');
  await dialog.getByRole('button',{name:'关联仓库'}).click();
  await dialog.getByRole('checkbox',{name:/team\/renamed/}).check();
  await dialog.getByRole('button',{name:'确认关联'}).click();
  await dialog.getByRole('button',{name:'解除关联 team/renamed'}).click();
  await dialog.getByRole('button',{name:'确认解除'}).click();
  await expect(dialog).not.toContainText('team/renamed');
  await expect.poll(async()=>(await read(api,url)).repositories.map(r=>r.id)).toEqual(['21']);
  await page.setViewportSize({width:390,height:800});
  await dialog.getByRole('button',{name:'解除关联 team/pay'}).click();
  await page.screenshot({path:info.outputPath('narrow.png')});
  await api.post(control(963,21,'revoke'));
  await expect(dialog).not.toContainText('team/pay',{timeout:10000});
  await expect(dialog.getByText('确认解除')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
});

test('慢核权期间解绑不提交解除，复核第二仓时第一仓解除不回传旧名称',async({page})=>{
  const api=page.request;
  const {url}=await setup(api,962);
  const view=await read(api,url);
  await post(api,url+'/associate',command(view,'21','31'));
  const barrier='http://127.0.0.1:18173/hold-repository?key=962/31';
  async function overlap(send,change) {
    await api.put(barrier);
    const pending=send();
    try {
      await expect.poll(async()=> (await (await api.get(barrier)).json()).reading).toBe(true);
      await change();
    } finally {
      await api.delete(barrier);
    }
    return pending;
  }
  const listing=await overlap(()=>api.get(url),()=>post(api,url+'/detach',command(view,'21')));
  expect(listing.status()).toBe(200);
  expect(JSON.stringify(await listing.json())).not.toContain('team/pay');
  const detached=await overlap(()=>api.post(url+'/detach',{data:command(view,'31')}),
    async()=>expect((await api.delete('/api/gitlab')).ok()).toBe(true));
  expect(detached.status()).toBe(409);
  await post(api,'/api/gitlab/token',{token:'pat-962'});
  expect((await read(api,url)).repositories.map(r=>r.id)).toEqual(['31']);
});

test('关联、解除不将非整数仓库编号截断为其他仓库',async({request:api})=>{
  const {url,root}=await setup(api,941);
  const view=await read(api,url+'/choices');
  for(const path of [url+'/associate',root+'/repositories']) {
    expect((await api.post(path,{data:command(view,31.5)})).status()).toBe(400);
  }
  expect((await read(api,url)).repositories).toEqual([]);
  await post(api,url+'/associate',command(view,'31'));
  expect((await api.post(url+'/background',{data:command(view,31.5)})).status()).toBe(400);
  expect((await read(api,url)).batches).toEqual([]);
  for(const id of [31.5,'31.5',3.1,'3.1e1',true,null,-1,0,'9223372036854775808']) {
    expect((await api.post(url+'/detach',{data:command(view,id)})).status()).toBe(400);
  }
  expect((await read(api,url)).repositories.map(r=>r.id)).toEqual(['31']);
});
