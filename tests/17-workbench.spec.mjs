import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { startApp, stop } from './runtime-app.mjs';

test('多人默认首页支持键盘登录，显式手册和历史书签保留旧入口',async({page,request})=>{
  const account='home-'+randomUUID(),password='local-account';
  expect((await request.post('/api/accounts',{data:{account,password}})).ok()).toBeTruthy();
  await page.goto('/');
  await expect(page).toHaveURL(/\/workbench\/$/);
  await page.getByLabel('账号',{exact:true}).fill(account);
  await page.getByLabel('密码',{exact:true}).fill(password);
  await page.getByLabel('密码',{exact:true}).press('Enter');
  await expect(page.getByRole('heading',{name:'工作概览'})).toBeVisible();
  await expect(page.getByRole('heading',{name:'个人简报'})).toBeVisible();
  await page.getByRole('link',{name:'跳过引导，前往个人资料'}).press('Enter');
  await expect(page.getByRole('heading',{name:'文档管理'})).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('heading',{name:'工作概览'})).toBeVisible();
  await page.getByRole('link',{name:'个人资料',exact:true}).press('Enter');
  const original=page.getByRole('link',{name:'打开原工作区'});
  await original.press('Enter');
  await expect(page.getByRole('heading',{name:'文档管理'})).toBeVisible();
  await page.goBack();
  await expect(original).toBeVisible();
  for(const path of ['/?manual='+randomUUID()+'#versions','/?scope=all#ask','/index.html']) {
    const r=await request.get(path,{headers:{Accept:'text/html'},maxRedirects:0});
    expect(r.status()).toBe(200);
    expect(await r.text()).toContain('/workspace.js');
  }
});

async function post(api,path,data) {
  const response=await api.post(path,{data});
  expect(response.status(),await response.text()).toBe(200);
  return response.json();
}

test('关闭工作台后旧页继续强制本人显式阅读，打开旧报告不能产生资格', async({request:api})=>{
  test.setTimeout(75000);
  const port=18267,host='http://127.0.0.1:'+port;
  const app=startApp(port,18174,{WORKBENCH_ENABLED:'false',DELIVERY_JDBC_URL:'jdbc:h2:mem:off;MODE=PostgreSQL'});
  try {
    await expect.poll(async()=> (await api.get(host+'/projects.html').catch(()=>null))?.status(),{timeout:30000}).toBe(200);
    for(const path of ['/','/workbench/','/workbench/p/'+randomUUID()]){
      const response=await api.get(host+path,{maxRedirects:0});
      expect(response.status()).toBe(302);
      expect(response.headers().location).toBe('/projects.html');
    }
    await post(api,host+'/api/accounts',{account:'off-'+randomUUID(),password:'local-test'});
    const {id}=await post(api,host+'/api/projects',{name:'旧页交付'});
    const root=host+'/api/projects/'+id,repo='delivery/off-'+randomUUID();
    await post(api,root+'/repository',{repository:repo});
    await post(api,root+'/connection',{token:'full-'+repo});
    expect((await api.post('http://127.0.0.1:18173/delivery-stage',{params:{repo,stage:'passed'}})).ok()).toBe(true);
    const task=await post(api,root+'/tasks',{issue:17,mr:8,environment:'production'});
    const path=root+'/tasks/'+task.id,{revision,sha}=task.snapshots.at(-1);
    const data={responsibilityVersion:task.responsibilityVersion,revision,sha};
    expect(await (await api.get(path)).json()).toMatchObject({read:false,canComplete:false});
    expect((await api.post(path+'/complete',{data})).status()).toBe(409);
    expect((await post(api,path+'/read',data)).canComplete).toBe(true);
    expect((await post(api,path+'/complete',data)).completed).toBe(true);
  } finally {await stop(app);}
});

test('正式包使用 MyBatis-Plus 和 JDBC，查看时点写入失败不能吞掉已展示事件',async({request:api},info)=>{
  test.setTimeout(120000);
  const port=18268,host='http://127.0.0.1:'+port;
  const jar=resolve(process.env.MANUAL_TEST_JAR || 'target/manual-workspace-0.1.0.jar');
  const url='jdbc:h2:file:'+info.outputPath('mixed')+';MODE=PostgreSQL;WRITE_DELAY=0';
  const run=(cmd,...args)=>execFileSync(cmd,args,{cwd:info.outputDir,encoding:'utf8',windowsHide:true});
  const entries=run('jar','tf',jar).split(/\r?\n/);
  expect(entries.some(f=>/^BOOT-INF\/lib\/mybatis-plus-core-.*\.jar$/.test(f))).toBe(true);
  const h2=entries.find(f=>/^BOOT-INF\/lib\/h2-.*\.jar$/.test(f));
  run('jar','xf',jar,h2);
  const fixture=sql=>expect(run('java','-cp',h2,'org.h2.tools.Shell','-url',url,'-user','','-password','','-sql',sql)).not.toContain('Error:');
  const user={account:'mixed-'+randomUUID(),password:'local-account'};
  const path=host+'/api/workbench/activity';
  const activity=async()=> (await api.get(path)).json();
  let app;
  async function boot(first=false){
    app=startApp(port,18174,{DELIVERY_JDBC_URL:url,DELIVERY_DB_USER:'',DELIVERY_DB_PASSWORD:''});
    await expect.poll(async()=> (await api.get(host+'/projects.html').catch(()=>null))?.status(),{timeout:30000}).toBe(200);
    await post(api,host+(first?'/api/accounts':'/api/account-session'),user);
  }
  try {
    await boot(true);
    const {id}=await post(api,host+'/api/projects',{name:'事务回滚'});
    const root=host+'/api/projects/'+id;
    await post(api,root+'/repository',{repository:'team/pay'});
    await post(api,root+'/connection',{token:'task-'+randomUUID()});
    const task=await post(api,root+'/tasks',{issue:51,mr:1,environment:'production'});
    await stop(app);
    fixture("alter table workbench_visit add constraint stop_insert check(period <> 'today')");
    await boot();
    const before=await activity();
    expect(before.items.map(item=>item.key)).toEqual([task.id+'/1']);
    expect((await api.post(path+'/seen',{data:before.receipt})).status()).toBe(500);
    expect(await activity()).toMatchObject({previous:null,items:before.items});
    await stop(app);
    fixture('alter table workbench_visit drop constraint stop_insert');
    await boot();
    const retry=await activity();
    await post(api,path+'/seen',retry.receipt);
    expect(await activity()).toMatchObject({previous:retry.asOf,items:[]});
  } finally {if(app) await stop(app);}
});
