import {test,expect} from '@playwright/test';
import {randomUUID,createHash} from 'node:crypto';

async function post(api,path,data={}) {
  const response=await api.post(path,{data});
  expect(response.status(),await response.text()).toBe(200);
  return response.json();
}
const register=api=>post(api,'/api/accounts',{account:'b06-'+randomUUID(),password:'test-member'});
async function fixture(api) {
  const owner=await register(api);
  const {id}=await post(api,'/api/projects',{name:'结算核对'});
  const root='/api/projects/'+id;
  await post(api,root+'/repository',{repository:'team/pay'});
  const token='task-'+randomUUID();
  await post(api,root+'/connection',{token});
  const task=await post(api,root+'/tasks',{issue:51,mr:1,environment:'production'});
  return {owner,id,root,task,token,url:root+'/tasks/'+task.id};
}

const path='/api/workbench/activity';
async function read(api,params={}) {
  const result=await api.get(path,{params});
  expect(result.status()).toBe(200);
  return result.json();
}

test('个人简报只确认已展示的变化，预取、跨窗口和迟到的旧回执不吞未结',async({request:api})=>{
  const {url,task}=await fixture(api);
  const first=await read(api);
  expect(first).not.toHaveProperty('sourceTime');
  expect(first.highlights.open[0].reason).toContain('证据状态未知');
  expect(first.accessRevision).toBeTruthy();
  expect(first.zone).toBe('Asia/Shanghai');
  expect(first.items.map(row=>row.key)).toEqual([task.id+'/1']);
  expect((await read(api)).previous).toBeNull();
  const current=await read(api);
  await post(api,path+'/seen',current.receipt);
  await post(api,path+'/seen',first.receipt);
  const again=await read(api);
  expect(again.previous).toBe(current.asOf);
  expect(again.items).toEqual([]);
  expect(again.counts).toMatchObject({open:1,changes:1});
  expect((await read(api,{window:'week'})).items).toHaveLength(1);
  expect((await (await api.get(url)).json()).read).toBe(false);
  await post(api,url+'/cancel',{reason:'结束检查'});
  const changed=await read(api);
  expect(changed.items.map(row=>row.reason)).toEqual(['取消']);
  expect(changed.counts.open).toBe(0);
})

test('已核实失败的待办保留 P0，本地简报不降级也不返回受限测试结论',async({request:api})=>{
  const {account}=await register(api);
  const {id}=await post(api,'/api/projects',{name:'本地职责'});
  const root='/api/projects/'+id,repo='delivery/duty-'+randomUUID().replaceAll('-','');
  await post(api,root+'/repository',{repository:repo});
  await post(api,root+'/connection',{token:'full-'+repo});
  expect((await api.post('http://127.0.0.1:18173/delivery-stage',{params:{repo,stage:'failed'}})).ok()).toBe(true);
  const task=await post(api,root+'/tasks',{issue:17,mr:8,environment:'production'});
  await post(api,'/api/workbench/todos/'+id+'/'+task.id,{assignee:account,term:task.responsibilityVersion,version:0});
  const duties=await (await api.get('/api/workbench/todos')).json();
  expect(duties.items.find(item=>item.role==='confirm').priority).toBe('P0');
  const brief=await read(api);
  expect(brief.counts.open).toBe(1);
  expect(brief.highlights.open[0].reason).toContain('证据状态未知');
  expect(brief.highlights.open[0].reason).toContain('确认 ·');
  expect(brief.highlights.open[0].reason).toContain('补证 ·');
  expect(brief.highlights.open[0].reason).toContain('核对测试和运行版本');
  const failure=task.snapshots.at(-1).items.flatMap(i=>i.evidence).find(e=>e.url.includes('/81/'));
  await api.post('http://127.0.0.1:18173/delivery-stage',{params:{repo,stage:'explained',corrects:failure.digest}});
  expect((await api.get(root+'/tasks/'+task.id)).ok()).toBeTruthy();
  const remaining=await read(api);
  expect(remaining.counts.open).toBe(1);
  expect(remaining.highlights.open[0].reason).toContain('确认 ·');
  expect(remaining.highlights.open[0].reason).not.toContain('补证 ·');
  expect(JSON.stringify(brief.highlights)).not.toMatch(/P[0-3]|测试失败|证据冲突/);
})

test('双栏首页分开未结和变化，刷新、切换与继续工作不改变阅读',async({page,request},info)=>{
  test.setTimeout(60000);
  const api=page.request;
  const {url,task}=await fixture(api);
  const {account}=await (await api.get('/api/account-session')).json();
  await register(request);
  const pending=await post(request,'/api/projects',{name:'未加入聚合'});
  await post(request,'/api/projects/'+pending.id+'/members',{account});
  await page.setViewportSize({width:1440,height:1000});
  const shown=page.waitForResponse(r=>r.url().endsWith(path+'/seen'));
  await page.goto('/workbench/');
  const panel=page.getByRole('region',{name:'工作动态'});
  await expect(panel.getByRole('heading',{name:'个人简报'})).toBeVisible();
  await expect(panel.getByRole('list',{name:'本次变化'})).toContainText(task.id.slice(0,8));
  await expect(panel).not.toContainText(pending.name);
  await expect(panel).toContainText('建议行动');
  expect((await shown).ok()).toBe(true);
  await page.screenshot({path:info.outputPath('brief.png')});
  await panel.getByRole('button',{name:'刷新动态'}).click();
  await expect(panel).toContainText('本窗口暂无新变化');
  await expect(panel.getByRole('list',{name:'未结交付'})).toContainText(task.id.slice(0,8));
  await panel.getByRole('button',{name:'近七天'}).click();
  await expect(panel.getByRole('list',{name:'本次变化'})).toContainText(task.id.slice(0,8));
  await page.getByRole('button',{name:'继续核对交付'}).click();
  await expect(page.getByRole('heading',{name:'我负责的交付'})).toBeFocused();
  expect((await (await api.get(url)).json()).read).toBe(false);
  await page.setViewportSize({width:375,height:760});
  await panel.scrollIntoViewIfNeeded();
  await expect.poll(()=>page.locator('main').evaluate(el=>el.scrollWidth<=el.clientWidth)).toBeTruthy();
  await page.screenshot({path:info.outputPath('brief-mobile.png')});
})

test('被指派补证的成员看见未结和建议，撤权后旧回执不能推进查看',async({page,request})=>{
  const api=page.request;
  const {root,id,task}=await fixture(api);
  const guest=await register(request);
  await post(api,root+'/members',{account:guest.account});
  expect((await read(request)).counts.open).toBe(0);
  await post(request,root+'/accept');
  expect((await read(request)).counts.open).toBe(0);
  await post(api,'/api/workbench/todos/'+id+'/'+task.id,{
    assignee:guest.account,due:'2020-01-01',version:0,term:task.responsibilityVersion
  });
  const assigned=await read(request);
  expect(assigned.counts.open).toBe(1);
  expect(assigned.items.map(row=>row.reason)).toContain('指派补证');
  for (const [version,due] of [[1,'2020-01-01'],[2,'2020-01-02']]) {
    await post(api,'/api/workbench/todos/'+id+'/'+task.id,{
      assignee:guest.account,due,version,term:task.responsibilityVersion
    });
  }
  expect((await read(request)).items.map(row=>row.reason).sort()).toEqual(['指派补证','调整补证期限'].sort());
  expect(assigned.highlights.open[0].reason).toContain('补证');
  expect(assigned.highlights.risks[0].reason).toContain('逾期');
  expect((await api.delete(root+'/members/'+guest.account)).ok()).toBe(true);
  expect((await request.post(path+'/seen',{data:assigned.receipt})).status()).toBe(409);
  const removed=await read(request);
  expect(removed.previous).toBeNull();
  expect(removed.counts.open).toBe(0);
  expect(JSON.stringify(removed)).not.toContain('结算核对');
})

test('已打开的简报撤销仓库连接后遮蔽旧结论，旧回执失效',async({page})=>{
  const api=page.request;
  const {root}=await fixture(api);
  const initial=await read(api);
  await page.goto('/workbench/');
  const panel=page.getByRole('region',{name:'工作动态'});
  await expect(panel.getByRole('list',{name:'未结交付'})).toBeVisible();
  expect((await api.delete(root+'/connection')).ok()).toBe(true);
  await expect(panel.getByRole('list',{name:'未结交付'})).toHaveCount(0,{timeout:8000});
  expect((await api.post(path+'/seen',{data:initial.receipt})).status()).toBe(409);
  await panel.getByRole('button',{name:'刷新动态'}).click();
  await expect(panel).toContainText('外部证据待核实');
  await expect(panel.getByRole('list',{name:'未结交付'})).toContainText('证据状态未知');
})

test('按需核对项目来源，仅 GitLab 端撤权时清除仓库时点并保留本地职责',async({page})=>{
  const api=page.request;
  const {id,token}=await fixture(api);
  const user=1000+createHash('sha256').update(token).digest().readUInt32BE();
  const state='http://127.0.0.1:18173/source-state?user='+user+'&repo=21&mode=revoke';
  await page.goto('/workbench/');
  const panel=page.getByRole('region',{name:'工作动态'});
  await panel.getByRole('combobox',{name:'核实同步来源'}).selectOption(id,{timeout:5000});
  await expect(panel).toContainText('team/pay');
  await expect(panel).toContainText('最近成功同步');
  expect((await api.post(state)).ok()).toBe(true);
  try {
    await expect(panel).toContainText('同步范围未知',{timeout:12000});
    await expect(panel).not.toContainText('team/pay');
    const snapshot=await read(api);
    expect(snapshot.highlights.open[0].reason).toContain('证据状态未知');
    expect(snapshot).not.toHaveProperty('sourceTime');
  } finally {await api.delete(state)}
})

import {execFileSync} from 'node:child_process';
import {resolve} from 'node:path';
import {startApp,stop} from './runtime-app.mjs';

test('自然日边界、分页与同刻变化，每页只确认已展示的变化',async({request},info)=>{
  test.setTimeout(90000);
  const port=26514,base='http://127.0.0.1:'+port;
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

    const {id}=await post(request,base+'/api/projects',{name:'夜间交付'});
    const root=base+'/api/projects/'+id;
    await post(request,root+'/repository',{repository:'team/pay'});
    await post(request,root+'/connection',{token:'task-'+randomUUID()});
    await post(request,root+'/tasks',{issue:51,mr:1,environment:'production'});
    await stop(app);
    // Seed an isolated, stopped H2 fixture. Read all results through the public endpoint.
    const day=86400000, midnight=Math.floor((Date.now()+8*3600000)/day)*day-8*3600000;
    const at=n=>new Date(midnight+n).toISOString();
    const sql=[
      "update delivery_task_event set occurred='"+at(-6*day-1)+"'",
      ...[-6*day,-1,...Array(11).fill(0)].map((offset,i)=>
        "insert into delivery_task_event select task,"+(i+2)+",action,actor,assignee,'"+at(offset)+"' from delivery_task_event where seq=1")
    ].join(';');
    expect(run('java','-cp',h2,'org.h2.tools.Shell','-url',url,'-user','','-password','','-sql',sql)).not.toContain('Error:');
    await boot();
    await post(request,base+'/api/account-session',user);
    const query=async params=>(await request.get(base+path,{params})).json();
    const today=await query({});
    expect(today.counts).toMatchObject({open:1,changes:11});

    expect(today.items).toHaveLength(10);
    const week=await query({window:'week'});
    expect(week.counts).toMatchObject({open:1,changes:13});
    expect((await request.get(base+path,{params:{window:'week',cursor:today.nextCursor}})).status()).toBe(409);
    const end=await query({cursor:today.nextCursor});
    expect(new Set([...today.items,...end.items].map(item=>item.key)).size).toBe(11);
    await post(request,base+path+'/seen',end.receipt);
    expect((await query({})).items).toEqual(today.items);
    await post(request,base+path+'/seen',today.receipt);
    expect((await query({})).items).toEqual([]);
    expect((await query({window:'week'})).previous).toBeNull();
    await post(request,base+path+'/seen',week.receipt);
    const last=await query({window:'week',cursor:week.nextCursor});
    expect(last.items).toHaveLength(3);
    await post(request,base+path+'/seen',last.receipt);
    expect((await query({window:'week'})).items).toEqual([]);
    await stop(app);
    // Simulate an event timestamped before the read but only committed after the acknowledgement.
    const late="insert into delivery_task_event select task,15,'转交',actor,assignee,'"+at(0)+"' from delivery_task_event where seq=1";
    expect(run('java','-cp',h2,'org.h2.tools.Shell','-url',url,'-user','','-password','','-sql',late)).not.toContain('Error:');
    await boot();
    await post(request,base+'/api/account-session',user);
    const delayed=await query({});
    expect(delayed.items.map(item=>item.reason)).toEqual(['转交']);
    await post(request,base+path+'/seen',delayed.receipt);
    expect((await query({})).items).toEqual([]);
  } finally {if(app) await stop(app)}
})

test('撤权重邀后即使项目集合完全一致也不能确认旧简报',async({page,request})=>{
  const api=page.request;
  await register(api);
  const {id}=await post(api,'/api/projects',{name:'重新加入'});
  const root='/api/projects/'+id;
  const {account}=await register(request);
  const join=async()=>{
    await post(api,root+'/members',{account});
    await post(request,root+'/accept');
  };
  await join();
  const projectBefore=await read(request,{project:id});
  const before=await read(request);
  expect(before.joined).toEqual({[id]:'重新加入'});
  expect((await api.delete(root+'/members/'+account)).ok()).toBe(true);
  await join();
  expect((await request.post(path+'/seen',{data:before.receipt})).status()).toBe(409);
  expect((await request.post(path+'/seen',{data:projectBefore.receipt})).status()).toBe(409);
  expect((await read(request,{project:id})).previous).toBeNull();
  const after=await read(request);
  expect(after.previous).toBeNull();
  expect(after.joined).toEqual(before.joined);
  expect(after.accessRevision).not.toBe(before.accessRevision);
  await post(request,path+'/seen',after.receipt);
  expect((await read(request)).previous).toBe(after.asOf);
});

test('个人简报收集变化时短暂可见的项目不得进入统计和回执',async({request},info)=>{
  test.setTimeout(120000);
  const port=18265,base='http://127.0.0.1:'+port;
  const jar=resolve(process.env.MANUAL_TEST_JAR || 'target/manual-workspace-0.1.0.jar');
  const url='jdbc:h2:file:'+info.outputPath('transient')+';MODE=PostgreSQL;WRITE_DELAY=0';
  const run=(cmd,...args)=>execFileSync(cmd,args,{cwd:info.outputDir,encoding:'utf8',windowsHide:true});
  const h2=run('jar','tf',jar).split(/\r?\n/).find(f=>/^BOOT-INF\/lib\/h2-.*\.jar$/.test(f));
  run('jar','xf',jar,h2);
  let app;
  async function boot(){
    app=startApp(port,18174,{DELIVERY_JDBC_URL:url,DELIVERY_DB_USER:'',DELIVERY_DB_PASSWORD:''});
    await expect.poll(async()=> (await request.get(base+'/projects.html').catch(()=>null))?.status(),
      {timeout:30000}).toBe(200);
  }
  const user={account:'window-'+randomUUID(),password:'test-member'};
  try {
    await boot();
    await post(request,base+'/api/accounts',user);
    const {id}=await post(request,base+'/api/projects',{name:'短时可见'});
    const root=base+'/api/projects/'+id;
    await post(request,root+'/repository',{repository:'team/pay'});
    await post(request,root+'/connection',{token:'task-'+randomUUID()});
    await post(request,root+'/tasks',{issue:51,mr:1,environment:'production'});
    await stop(app);
    // In this isolated H2 fixture the membership exists only during the event query.
    const sql="alter table delivery_member rename to fixture_members;"+
      "create view delivery_member as select * from fixture_members where exists("+
      "select 1 from information_schema.sessions where session_id=session_id()"+
      " and lower(executing_statement) like '%join delivery_task_event%')";
    expect(run('java','-cp',h2,'org.h2.tools.Shell','-url',url,'-user','','-password','','-sql',sql)).not.toContain('Error:');
    await boot();
    await post(request,base+'/api/account-session',user);
    const response=await request.get(base+path);
    expect(response.status(),await response.text()).toBe(409);
    expect(await response.text()).not.toContain('短时可见');
  } finally {if(app) await stop(app)}
});

test('双栏逐页确认变化，查看第一页不吞未展示的下一页',async({page},info)=>{
  const api=page.request;
  const {id,task,owner}=await fixture(api);
  for(let version=0;version<11;version++) {
    await post(api,'/api/workbench/todos/'+id+'/'+task.id,{
      assignee:owner.account,term:task.responsibilityVersion,version,due:'2030-02-'+String(version+1).padStart(2,'0')
    });
  }
  const displayed=()=>page.waitForResponse(r=>r.url().endsWith(path+'/seen') && r.request().method()==='POST',{timeout:10000});
  const first=displayed();
  await page.goto('/workbench/');
  expect((await first).status()).toBe(200);
  const rows=page.getByRole('list',{name:'本次变化'}).getByRole('listitem');
  await expect(rows).toHaveCount(10);
  const remaining=await read(api);
  expect(remaining.items).toHaveLength(2);
  const heading=page.getByRole('heading',{name:'上次查看后变化'});
  await heading.scrollIntoViewIfNeeded();
  await page.screenshot({path:info.outputPath('brief-first.png')});
  const last=displayed();
  await page.getByRole('button',{name:'继续查看变化'}).click();
  expect((await last).status()).toBe(200);
  await expect(rows).toHaveCount(2);
  await expect(heading).toBeFocused();
  await expect(rows.first()).toBeInViewport();
  expect((await read(api)).items).toEqual([]);
  await page.screenshot({path:info.outputPath('brief-last.png')});
});
