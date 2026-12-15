import { test, expect } from '@playwright/test';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';

test('并发首次注册、失败重试和重启后，只有迁移获得者能重放二版地址',async ({browser},info)=>{
  test.setTimeout(100000);
  const dir=info.outputPath('legacy-import'); await mkdir(dir,{recursive:true});
  const jar=resolve(process.env.MANUAL_TEST_JAR || 'target/manual-workspace-0.1.0.jar');
  const javaHome=spawnSync('java',['-XshowSettings:properties','-version'],{encoding:'utf8'}).stderr.match(/^\s*java\.home = (.+)$/m)[1].trim();
  const java=resolve(javaHome,'bin',process.platform==='win32'?'java.exe':'java');
  const baseURL='http://127.0.0.1:18087';
  const alice=await browser.newContext({baseURL}),bob=await browser.newContext({baseURL});
  let app;
  async function start(env) {
    app=spawn(java,['-jar',jar],{cwd:dir,stdio:'ignore',windowsHide:true,env:{...process.env,
      LOGGING_FILE_NAME:resolve(dir,'application.log'),SERVER_PORT:'18087',SPRING_DATASOURCE_URL:'jdbc:h2:file:./v2;WRITE_DELAY=0',...env}});
    await expect.poll(async()=>(await alice.request.get('/projects.html').catch(()=>null))?.status(),{timeout:20000}).toBe(200);
  }
  async function stop() {if(app && app.exitCode===null && app.signalCode===null){const end=once(app,'exit');app.kill();await end;}}
  const target={DELIVERY_JDBC_URL:process.env.MIGRATION_TEST_JDBC_URL || 'jdbc:h2:file:./team;MODE=PostgreSQL;WRITE_DELAY=0',DELIVERY_DB_USER:process.env.DELIVERY_TEST_DB_USER || '',DELIVERY_DB_PASSWORD:process.env.DELIVERY_TEST_DB_PASSWORD || ''};
  const manual='24a0e2f0-e1c1-4ef9-aae2-4758f4da91a0', chat='db9ea69a-0e02-4e32-b44d-0003b5eb1500';
  const credentials=account=>({data:{account,password:'migration-test'}});
  const digest=async()=>createHash('sha256').update(await readFile(resolve(dir,'v2.mv.db'))).digest('hex');
  try {
    await start({SPRING_SQL_INIT_ENCODING:'UTF-8',SPRING_SQL_INIT_SCHEMA_LOCATIONS:'file:'+resolve('tests/legacy-workspace.sql').replaceAll('\\','/')+',classpath:schema.sql'});
    expect(await (await alice.request.get('/api/manuals')).json()).toHaveLength(2);
    await stop();
    const before=await digest();
    await start({...target,DELIVERY_LEGACY_URL:'jdbc:h2:file:./mistyped'});
    expect((await alice.request.post('/api/accounts',credentials('alice'))).status()).toBe(503);
    await stop();
    await writeFile(resolve(dir,'interrupt.sql'),"alter table conversation_turn add constraint interrupt_import check (status <> 'COMPLETE');");
    await writeFile(resolve(dir,'resume.sql'),'alter table conversation_turn drop constraint interrupt_import;');
    await start({...target,SPRING_SQL_INIT_DATA_LOCATIONS:'file:./interrupt.sql'});
    expect((await alice.request.post('/api/accounts',credentials('alice'))).ok()).toBe(false);
    await stop(); await start({...target,SPRING_SQL_INIT_DATA_LOCATIONS:'file:./resume.sql'});
    const clients=[alice,bob],names=['alice','bob'];
    const registrations=await Promise.all(clients.map((c,i)=>c.request.post('/api/accounts',credentials(names[i]))));
    expect(registrations.map(r=>r.status())).toEqual([200,200]);
    const counts=await Promise.all(clients.map(async c=>(await (await c.request.get('/api/manuals')).json()).length));
    expect([...counts].sort()).toEqual([0,2]);
    const winner=counts.indexOf(2),other=1-winner;
    for(const url of ['/api/conversations/'+chat,'/api/manuals/'+manual+'/passages?q=支付','/api/manuals/'+manual+'/versions/1/source/2'])
      expect((await clients[other].request.get(url)).status()).toBe(404);
    await stop();await start(target);
    await clients[winner].request.post('/api/account-session',credentials(names[winner]));
    const page=await clients[winner].newPage();
    await page.goto('/?manual='+manual+'&conversation='+chat+'#ask');
    await page.getByRole('region',{name:'回答',exact:true}).getByRole('link').first().click();
    await expect(page.locator('mark')).toHaveText('最多重试 3 次');
    expect(await (await clients[winner].request.get('/api/manuals')).json()).toHaveLength(2);
    expect(await digest()).toBe(before);
  } finally {await stop();await alice.close();await bob.close();}
});
