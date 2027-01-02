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
test('已加入范围、跨页和窗口隔离，查看只推进已展示空间，返回指标恢复焦点',async({page,request},info)=>{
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
  const earlier=await read({project:id});
  const snapshot=await read({project:id});
  expect(snapshot.previous).toBeNull();
  expect((await read({project:id})).previous).toBeNull();
  expect((await request.post(path+'/seen',{data:snapshot.receipt})).status()).toBe(409);
  await post(api,path+'/seen',snapshot.receipt);
  await post(api,path+'/seen',earlier.receipt);
  expect((await read({project:id})).previous).toEqual(snapshot.asOf);
  for(const params of [{project:other},{},{project:id,window:'week'}])
    expect((await read(params)).previous).toBeNull();
  const personal=await read({section:'open'});
  expect(personal.items[0].title).toContain('结算核对');
  await page.goto('/workbench/');
  await expect(page.getByRole('button',{name:'当前未结 1'})).toBeVisible();
  await expect(page.getByText('正在读取动态…')).toHaveCount(0);
  await page.getByRole('button',{name:'进入项目',exact:true}).click();
  await expect(page.getByRole('heading',{name:'项目动态'})).toHaveCount(1);
  await expect(page.getByRole('heading',{name:'我的交付动态'})).toHaveCount(0);
  const seen=[];
  page.on('request',req=>{
    if(req.url().endsWith(path+'/seen')) seen.push(req);
  });
  async function display(button) {
    const loaded=page.waitForResponse(r=>{
      const url=new URL(r.url());
      return url.pathname===path && !url.searchParams.has('access') && url.searchParams.get('project')===id && url.searchParams.get('window')==='week';
    });
    await button.click();
    const {receipt}=await (await loaded).json();
    expect(receipt?.token).toBeTruthy();
    const matching=()=>seen.filter(req=>req.postDataJSON().token===receipt.token);
    await expect.poll(()=>matching().length).toBe(1);
    expect((await matching()[0].response()).status()).toBe(200);
    return matching;
  }
  const summarySeen=await display(page.getByRole('button',{name:'近七天'}));
  const metric=page.getByRole('button',{name:'近期资料 11'});
  const main=page.locator('main');
  await main.evaluate(node=>{node.scrollTop=120});
  const position=await main.evaluate(node=>node.scrollTop);
  expect(position).toBeGreaterThan(0);
  const firstSeen=await display(metric);
  await page.screenshot({path:info.outputPath('document-detail.png')});
  const nextSeen=await display(page.getByRole('button',{name:'下一批动态'}));
  await expect(page.getByRole('list',{name:'指标明细'}).getByRole('listitem')).toHaveCount(1);
  await page.getByRole('button',{name:'返回项目指标'}).click();
  await expect(metric).toBeFocused();
  expect(await main.evaluate(node=>node.scrollTop)).toBe(position);
  await expect(page.getByRole('button',{name:'近七天'})).toHaveAttribute('aria-pressed','true');
  // Allow the returned summary to paint and any scheduled receipt to be sent.
  await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(done)))));
  for(const matching of [summarySeen,firstSeen,nextSeen]) {
    expect(await Promise.all(matching().map(async req=>(await req.response()).status()))).toEqual([200]);
  }
  await expect(page.getByText(/查看时间未保存/)).toHaveCount(0);
  await api.delete(root+'/members/'+guest.account);
  expect((await request.get(path,{params:scope})).status()).toBe(404);
});
test('已读失败报告仍列入需关注，阅读与风险判断独立',async({request:api,page})=>{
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
  const guest=await register(page.request);
  await post(api,root+'/members',{account:guest.account});
  await post(page.request,root+'/accept');
  const activity=async()=> (await (await page.request.get('/api/workbench/activity',{params:{project:id}})).json());
  const before=await activity();
  await api.post('http://127.0.0.1:18173/delivery-stage',{params:{repo,stage:'new'}});
  const changed=await (await api.get(root+'/tasks/'+task.id)).json();
  expect(changed.snapshots.at(-1).revision).toBeGreaterThan(revision);
  expect(await activity()).toMatchObject({counts:before.counts,factsRevision:before.factsRevision,highlights:before.highlights});
});
import {execFileSync} from 'node:child_process';
import {resolve} from 'node:path';
import {startApp,stop} from './runtime-app.mjs';

test('相同发布时间按稳定标识跨页，迟到的旧游标在版本改变后失效',async({request},info)=>{
  test.setTimeout(90000);
  const port=18266,base='http://127.0.0.1:'+port;
  const jar=resolve(process.env.MANUAL_TEST_JAR || 'target/manual-workspace-0.1.0.jar');
  const url='jdbc:h2:file:'+info.outputPath('timeline')+';MODE=PostgreSQL;WRITE_DELAY=0';
  const run=(cmd,...args)=>execFileSync(cmd,args,{cwd:info.outputDir,encoding:'utf8',windowsHide:true});
  const h2=run('jar','tf',jar).split(/\r?\n/).find(f=>/^BOOT-INF\/lib\/h2-.*\.jar$/.test(f));
  run('jar','xf',jar,h2);
  let app;
  async function boot(){
    app=startApp(port,18174,{DELIVERY_JDBC_URL:url,DELIVERY_DB_USER:'',DELIVERY_DB_PASSWORD:''});
    await expect.poll(async()=> (await request.get(base+'/projects.html').catch(()=>null))?.status(),
      {timeout:30000}).toBe(200);
  }
  const user={account:'timeline-'+randomUUID(),password:'test-member'};
  try {
    await boot();
    await post(request,base+'/api/accounts',user);
    const {id}=await post(request,base+'/api/projects',{name:'同刻发布'});
    const publish=i=>post(request,base+'/api/projects/'+id+'/documents',{filename:'说明'+i+'.md',text:'合成资料'});
    for(let i=0;i<12;i++) await publish(i);
    await stop(app);
    // Only change the timestamps of this test's closed, disposable H2 database.
    const result=run('java','-cp',h2,'org.h2.tools.Shell','-url',url,'-user','','-password','','-sql',
      'update delivery_document_version set published=current_timestamp');
    expect(result).not.toContain('Error:');
    await boot();
    await post(request,base+'/api/account-session',user);
    const query=cursor=>request.get(base+'/api/workbench/activity',{params:{
      project:id,window:'week',section:'documents',cursor
    }});
    const summary=async()=> (await request.get(base+'/api/workbench/activity',{params:{project:id,window:'week'}})).json();
    const seen=receipt=>post(request,base+'/api/workbench/activity/seen',receipt);
    const preview=await summary();
    await seen(preview.receipt);
    await summary();
    const first=await (await query()).json();
    const next=await (await query(first.nextCursor)).json();
    const items=[...first.items,...next.items];
    expect(items).toHaveLength(12);
    expect(items.filter(row=>row.fresh).map(row=>row.key)).toEqual(items.slice(3).map(row=>row.key));
    await seen(next.receipt);
    expect((await (await query()).json()).items.filter(row=>row.fresh)).toHaveLength(7);
    await seen(first.receipt);
    expect((await (await query()).json()).items.filter(row=>row.fresh)).toHaveLength(0);
    expect(new Set(items.map(i=>i.at)).size).toBe(1);
    const keys=items.map(i=>i.key);
    expect(keys).toEqual([...new Set(keys)].sort());
    await publish(12);
    expect((await query(first.nextCursor)).status()).toBe(409);
  } finally {if(app) await stop(app)}
});
