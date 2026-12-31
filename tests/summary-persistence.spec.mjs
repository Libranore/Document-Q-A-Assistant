import {test,expect} from '@playwright/test';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {resolve} from 'node:path';
import {startApp,stop} from './runtime-app.mjs';

test('摘要与预取不改变阅读标记、报告快照和交付历史，明确标读才有变化',async({page},info)=>{
  test.setTimeout(120000);
  const jar=resolve(process.env.MANUAL_TEST_JAR || 'target/manual-workspace-0.1.0.jar');
  const port=18263, base='http://127.0.0.1:'+port;
  const gitlab=process.env.SUMMARY_TEST_GITLAB || 'http://127.0.0.1:18173';
  const url='jdbc:h2:file:'+info.outputPath('summary')+';MODE=PostgreSQL;WRITE_DELAY=0';
  const run=(cmd,...args)=>execFileSync(cmd,args,{cwd:info.outputDir,encoding:'utf8',windowsHide:true});
  const h2=run('jar','tf',jar).split(/\r?\n/).find(f=>/^BOOT-INF\/lib\/h2-.*\.jar$/.test(f));
  run('jar','xf',jar,h2);
  // Only access this test's closed database. Compare the actual rows, not just counts.
  function sql(statement) {
    const text=run('java','-cp',h2,'org.h2.tools.Shell','-url',url,'-user','','-password','','-sql',statement);
    expect(text).not.toContain('Error:');
    return text.replace(/\(\d+ (?:rows?|row), \d+ ms\)/g,'').trim();
  }
  let app;
  async function boot(){
    app=startApp(port,Number(process.env.SUMMARY_TEST_REDIS_PORT || 18174),{
      DELIVERY_JDBC_URL:url,DELIVERY_GITLAB_URL:gitlab,DELIVERY_DB_USER:'',DELIVERY_DB_PASSWORD:'',
      DELIVERY_TASK_REFRESH_MS:'3600000',DELIVERY_SYNC_PERIOD_MS:'3600000',
    });
    await expect.poll(async()=> (await page.request.get(base+'/projects.html').catch(()=>null))?.status(),
      {timeout:30000}).toBe(200);
  }
  async function post(path,data){
    const response=await page.request.post(base+path,{data});
    expect(response.status(),await response.text()).toBe(200);
    return response.json();
  }
  const user={account:'probe-'+randomUUID(),password:'test-only'};
  const repo='delivery/summary-'+randomUUID().replaceAll('-','');
  try {
    await boot();
    await post('/api/accounts',user);
    const {id}=await post('/api/projects',{name:'隔离核对'});
    const root='/api/projects/'+id;
    await post(root+'/repository',{repository:repo});
    await post(root+'/connection',{token:'full-'+repo});
    expect((await page.request.post(gitlab+'/delivery-stage',{params:{repo,stage:'passed'}})).ok()).toBe(true);
    const task=await post(root+'/tasks',{issue:17,mr:8,environment:'production'});
    expect(task.canRead).toBe(true);
    const key=task.id;
    const rows=()=>sql(`select viewed_revision,viewed_by,viewed_at from delivery_task where id='${key}';
      select revision,recorded,rawtohex(hash('SHA-256',stringtoutf8(report))) from delivery_task_snapshot where task='${key}' order by revision;
      select * from delivery_task_event where task='${key}' order by seq;`);
    await stop(app);
    const before=rows();
    expect(before).toContain('null');
    await boot();
    await post('/api/account-session',user);
    const path=base+'/api/workbench/projects/'+id+'/tasks/'+key+'/summary';
    expect((await page.request.get(path,{headers:{Purpose:'prefetch'}})).status()).toBe(200);
    await page.goto(base+'/workbench/');
    await page.getByRole('button',{name:'进入项目'}).click();
    const open=page.getByRole('button',{name:'查看摘要'});
    await open.hover();
    await open.focus();
    await open.press('Enter');
    const drawer=page.getByRole('dialog',{name:'任务摘要'});
    await expect(drawer).toContainText('部署未知');
    await page.setViewportSize({width:375,height:740});
    await page.emulateMedia({colorScheme:'dark'});
    await drawer.getByRole('button',{name:'刷新摘要'}).click();
    await expect(drawer).toContainText('部署未知');
    await page.screenshot({path:info.outputPath('drawer-mobile.png')});
    await page.keyboard.press('Escape');
    await page.goBack();
    await expect(page.getByRole('heading',{name:'工作概览'})).toBeVisible();
    await stop(app);
    expect(rows()).toBe(before);
    await boot();
    await post('/api/account-session',user);
    const {revision,sha}=task.snapshots.at(-1);
    await post(root+'/tasks/'+key+'/read',{responsibilityVersion:task.responsibilityVersion,revision,sha});
    await stop(app);
    expect(rows()).not.toBe(before);
    expect(sql(`select viewed_by from delivery_task where id='${key}'`)).toContain(user.account);
  } finally {if(app) await stop(app);}
});

test('旧项目令牌被拒后在途同步不能恢复已失效的摘要来源',async({request})=>{
  test.setTimeout(90000);
  const port=18263, base='http://127.0.0.1:'+port;
  const gitlab=process.env.SUMMARY_TEST_GITLAB || 'http://127.0.0.1:18173';
  const app=startApp(port,Number(process.env.SUMMARY_TEST_REDIS_PORT || 18174),{
    DELIVERY_JDBC_URL:'jdbc:h2:mem:summary;MODE=PostgreSQL;DB_CLOSE_DELAY=-1',
    DELIVERY_GITLAB_URL:gitlab,DELIVERY_TASK_REFRESH_MS:'3600000',DELIVERY_SYNC_PERIOD_MS:'3600000',
  });
  const repo='delivery/summary-'+randomUUID().replaceAll('-',''), token='full-'+repo;
  const hold=gitlab+'/hold-task-tool?token='+encodeURIComponent(token);
  const deny=gitlab+'/deny?token='+encodeURIComponent(token);
  async function post(path,data={}) {
    const res=await request.post(base+path,{data});
    expect(res.status(),await res.text()).toBe(200);
    return res.json();
  }
  try {
    await expect.poll(async()=> (await request.get(base+'/projects.html').catch(()=>null))?.status(),
      {timeout:30000}).toBe(200);
    await post('/api/accounts',{account:'probe-'+randomUUID(),password:'test-only'});
    const {id}=await post('/api/projects',{name:'旧连接核对'});
    const root='/api/projects/'+id;
    await post(root+'/repository',{repository:repo});
    await post(root+'/connection',{token});
    const task=await post(root+'/tasks',{issue:17,mr:8,environment:'production'});
    const summary=base+'/api/workbench/projects/'+id+'/tasks/'+task.id+'/summary';
    const read=async()=> (await (await request.get(summary)).json()).sections.evidence.items;
    const sources=await read();
    expect(sources).toHaveLength(1);
    const access=async()=> (await request.get(summary+'/access',{
      headers:{'X-Preview-Sources':sources[0].accessKey},
    })).status();
    expect(await access()).toBe(200);
    await request.put(hold);
    const syncing=post(root+'/sync');
    try {
      await expect.poll(async()=> (await (await request.get(hold)).json()).reading).toBe(true);
      await request.post(deny);
      expect(await read()).toEqual([]);
      expect.soft(await access()).toBe(409);
    } finally {
      await request.delete(deny);
      await request.delete(hold);
      await syncing;
    }
    expect(await access()).toBe(409);
    await post(root+'/sync');
    expect(await read()).toHaveLength(1);
  } finally {await stop(app);}
});
