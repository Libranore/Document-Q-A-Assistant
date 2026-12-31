import { acceptInvitation } from './membership.mjs';
import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import {startApp,stop} from './runtime-app.mjs';
import { startRedis } from './redis-server.mjs';

async function post(client, url, data) {
  const response = await client.post(url, {data});
  expect(response.status(), await response.text()).toBe(200);
  return response.json();
}

test('项目问答中断后能找到原问题和已核实原文，继续沿用同一会话', async ({page}) => {
  const client = page.request;
  const key = randomUUID().slice(0,8);
  await post(client, '/api/accounts', {account:'resume'+key,password:'private-test-password'});
  const {id} = await post(client, '/api/projects', {name:'值班组'});
  const root = '/api/projects/'+id;
  await post(client, root+'/documents', {filename:'排班.md',text:'值班安排在周六。'});
  await post(client, root+'/repository', {repository:'team/collab'});
  await post(client, root+'/connection', {token:'full-'+key});
  const question = '值班安排写了什么？'+key;
  const fault='http://127.0.0.1:18082/history-outage';
  await client.put(fault,{data:{question}});
  try {
    const paused=await post(client, root+'/questions',{question});
    expect(paused.run.status).toBe('paused');
    expect(paused.answer).toContain('周六');
    expect(paused.citations[0].sha).toBe('v1');
    await page.goto('/projects.html?project='+id);
    await page.getByRole('link',{name:question}).click();
    await expect(page.getByRole('article')).toContainText('模型');
    await expect(page.getByRole('article')).toContainText('周六');
    await client.delete(fault,{data:{question}});
    await page.getByRole('button',{name:'继续',exact:true}).click();
    await expect(page.getByRole('button',{name:'继续',exact:true})).toHaveCount(0);
    const url=root+'/conversations/'+paused.id;
    const done=await post(client,url+'/resume',{});
    expect(done.id).toBe(paused.id);
    expect(done.run.status).toBe('complete');
    expect(done.answer).toContain('周六');
    expect(done.citations).toEqual(paused.citations);
  } finally {await client.delete(fault,{data:{question}});}
});

test('模型重试消耗共享额度，等待后自动完成；Redis 故障时保留已查原文',async({browser},info)=>{
  test.setTimeout(120000);
  const redisPort=18176;
  const member=await browser.newContext({baseURL:'http://127.0.0.1:18175'});
  const client=member.request, page=await member.newPage();
  const app=startApp(18175,redisPort);
  let redis=startRedis(redisPort);
  try {
    await expect.poll(async()=>(await client.get('/projects.html').catch(()=>null))?.status(),{timeout:20000}).toBe(200);
    const key=randomUUID().slice(0,8);
    await post(client,'/api/accounts',{account:'quota'+key,password:'private-test-password'});
    const {id}=await post(client,'/api/projects',{name:'额度窗口'}),root='/api/projects/'+id;
    await post(client,root+'/documents',{filename:'排班.md',text:'值班安排在周六。'});
    await post(client,root+'/repository',{repository:'team/collab'});
    await post(client,root+'/connection',{token:'full-'+key});
    const question='值班安排写了什么？'+key;
    const ask=q=>post(client,root+'/questions',{question:q});
    const fault='http://127.0.0.1:18082/history-outage';
    await client.put(fault,{data:{question}});
    const [failed,first]=await Promise.all([ask(question),ask(question+'一')]);
    expect(failed.run).toMatchObject({status:'paused',calls:2});
    expect(first.run).toMatchObject({status:'complete',calls:1});
    await client.delete(fault,{data:{question}});
    await Promise.all([ask(question+'二'),ask(question+'三')]);
    const sixth=await ask(question+'四');
    expect(sixth.run).toMatchObject({status:'waiting',calls:0});
    await page.goto('/projects.html?project='+id+'&conversation='+sixth.id);
    await expect(page.getByRole('article')).toContainText('等待');
    await expect.poll(async()=>(await (await client.get(root+'/conversations/'+sixth.id)).json()).run.status,{timeout:35000}).toBe('complete');
    const done=await (await client.get(root+'/conversations/'+sixth.id)).json();
    expect(done.run.calls).toBe(1);expect(done.run.waitMs).toBeGreaterThan(0);
    await expect(page.getByRole('article')).not.toContainText('等待共享模型额度');
    await stop(redis);
    const paused=await ask(question);
    expect(paused.run).toMatchObject({status:'paused',calls:0});
    expect(paused.run.reason).toContain('Redis');expect(paused.answer).toContain('周六');
    const fallback=await (await client.get(root+'/search',{params:{q:'值班安排'}})).json();
    expect(fallback.hits[0].passage).toContain('周六');
    expect(fallback.metrics).toMatchObject({hit:false,searches:1});
    redis=startRedis(redisPort);
    await page.goto('/projects.html?project='+id+'&conversation='+paused.id);
    await page.getByRole('button',{name:'继续',exact:true}).click();
    await expect(page.getByRole('button',{name:'继续',exact:true})).toHaveCount(0);
    expect((await (await client.get(root+'/conversations/'+paused.id)).json()).run.status).toBe('complete');
    await info.attach('共享额度',{body:JSON.stringify([failed.run,first.run,sixth.run,done.run,paused.run]),contentType:'application/json'});
  } finally {await stop(redis);await stop(app);await member.close();}
});

test('相同检索逐次比较关闭和开启缓存的检索次数、耗时与版本引用',async({browser},info)=>{
  test.setTimeout(90000);
  const member=await browser.newContext({baseURL:'http://127.0.0.1:18175'});
  const page=await member.newPage(), client=member.request;
  const credentials={account:'cache'+randomUUID().slice(0,8),password:'private-test-password'};
  const db=process.env.DELIVERY_RUNTIME_TEST_JDBC_URL || 'jdbc:h2:file:'+info.outputPath('cache')+';MODE=PostgreSQL;WRITE_DELAY=0';
  const start=cache=>startApp(18175,18174,{DELIVERY_JDBC_URL:db,DELIVERY_SEARCH_CACHE:String(cache)});
  const ready=()=>expect.poll(async()=>(await client.get('/projects.html').catch(()=>null))?.status(),{timeout:20000}).toBe(200);
  let app=start(false);
  try {
    await ready();await post(client,'/api/accounts',credentials);
    const project=await post(client,'/api/projects',{name:'检索回放'}),root='/api/projects/'+project.id;
    const paragraphs=Array.from({length:60},(_,i)=>'第 '+(i+1)+' 项发布检查由研发审核。');
    await post(client,root+'/documents',{filename:'排班.md',text:['值班安排在周六。',...paragraphs].join('\n\n')});
    const question='值班安排写了什么？';
    const search=async()=> (await client.get(root+'/search',{params:{q:question}})).json();
    const replay=async()=>{
      const searches=[];
      for(let i=0;i<5;i++) searches.push(await search());
      const api=await post(client,root+'/questions',{question});
      await page.goto('/projects.html?project='+project.id);
      await page.getByLabel('你的问题').fill(question);
      await page.getByRole('button',{name:'发送问题'}).click();
      await expect(page.getByRole('article')).toContainText(api.answer);
      await page.getByRole('link',{name:/排班.md/}).click();
      await expect(page.getByRole('blockquote')).toHaveText(api.citations[0].quote);
      const webURL=new URL(page.url());
      const web=await (await client.get(root+'/conversations/'+webURL.searchParams.get('conversation')+'/evidence/'+webURL.searchParams.get('evidence'))).json();
      const cited=await (await client.get(api.citations[0].href)).json();
      expect(web.document.ref).toEqual(cited.document.ref);
      return {searches,answer:api.answer,ref:cited.document.ref};
    };
    const plain=await replay();
    await stop(app);app=start(true);await ready();await post(client,'/api/account-session',credentials);
    const cached=await replay();
    expect(cached.answer).toBe(plain.answer);expect(cached.ref).toEqual(plain.ref);
    for(const found of [...plain.searches,...cached.searches]) expect(found.hits).toEqual(plain.searches[0].hits);
    expect(plain.searches.map(r=>r.metrics.searches)).toEqual([1,1,1,1,1]);
    expect(cached.searches.map(r=>r.metrics.searches)).toEqual([1,0,0,0,0]);
    await post(client,root+'/index/rebuild',{});
    expect((await search()).metrics.hit).toBe(false);
    const summary=rows=>({searches:rows.reduce((n,r)=>n+r.metrics.searches,0),
      hitRate:rows.filter(r=>r.metrics.hit).length/rows.length,micros:rows.map(r=>r.metrics.micros)});
    await info.attach('重复检索对照',{body:JSON.stringify({off:summary(plain.searches),on:summary(cached.searches)}),contentType:'application/json'});
  } finally {await stop(app);await member.close();}
});

test('服务重启后从检查点重领，预算暂停与重复继续保留唯一事件和引用',async({browser},info)=>{
  test.setTimeout(75000);
  const key=randomUUID().slice(0,8), question='财务核对暗号写了什么？'+key;
  const credentials={account:'restart'+key,password:'private-test-password'};
  const member=await browser.newContext({baseURL:'http://127.0.0.1:18175'});
  const client=member.request,page=await member.newPage();
  const file=info.outputPath('checkpoint').replaceAll('\\','/');
  const db=process.env.DELIVERY_RUNTIME_TEST_JDBC_URL || 'jdbc:h2:file:'+file+';MODE=PostgreSQL;WRITE_DELAY=0';
  const settings={MANUAL_MODEL_KEY:'restart-only',DELIVERY_INQUIRY_LEASE_MS:'1200',DELIVERY_JDBC_URL:db};
  const ready=()=>expect.poll(async()=>(await client.get('/projects.html').catch(()=>null))?.status(),{timeout:20000}).toBe(200);
  let app=startApp(18175,18174,settings);
  const hold='http://127.0.0.1:18082/hold-history';
  try {
    await ready();
    await post(client,'/api/accounts',credentials);
    const {id}=await post(client,'/api/projects',{name:'重启演练'}),root='/api/projects/'+id;
    await post(client,root+'/repository',{repository:'team/collab'});
    await post(client,root+'/connection',{token:'full-'+key});
    // The GitLab file read outlasts a lease while the worker continues to renew it.
    await client.post('http://127.0.0.1:18173/delay-next-file?token=full-'+key);
    const slow=await post(client,root+'/questions',{question});
    expect(slow.run.status).toBe('complete');
    expect(slow.answer).toContain('银杏');
    await client.put(hold,{data:{question}});
    const pending=client.post(root+'/questions',{data:{question}}).catch(()=>null);
    let url;
    await expect.poll(async()=>{
      const entries=await (await client.get(root+'/conversations')).json();
      if(!entries.length) return;
      url=root+'/conversations/'+entries[0].id;
      const chat=await (await client.get(url)).json();
      return chat.run.calls===1 && chat.answer.includes('银杏');
    }).toBe(true);
    await stop(app);await pending;
    await client.delete(hold,{data:{question}});
    app=startApp(18175,18174,{...settings,DELIVERY_INQUIRY_STEP_BUDGET:'1'});
    await ready();await post(client,'/api/account-session',credentials);
    const paused=await (await client.get(url)).json();
    expect(paused.run).toMatchObject({status:'paused',completed:['已检索可读原文']});
    expect(paused.run.reason).toContain('租约');
    await page.goto('/projects.html?project='+id);
    await page.getByRole('link',{name:question}).click();
    await expect(page.getByRole('article')).toContainText('银杏');
    // A different access scope applies before the next evidence read.
    await client.delete(root+'/connection');
    expect((await client.get(paused.citations[0].href)).status()).toBe(404);
    await page.getByRole('button',{name:'继续',exact:true}).click();
    await expect(page.getByRole('article')).toContainText('预算');
    await expect(page.getByRole('article')).not.toContainText('银杏');
    const both=await Promise.all([post(client,url+'/resume',{}),post(client,url+'/resume',{})]);
    expect(both.every(c=>c.id===paused.id)).toBe(true);
    const done=await (await client.get(url)).json();
    expect(done.run.status).toBe('complete');
    expect(done.run.completed).toEqual(['已检索可读原文','已核对问题范围','已核验回答及引用']);
    expect(done.citations).toEqual([]);
    expect(done.run.calls).toBe(1);
  } finally {
    await client.delete(hold,{data:{question}});await stop(app);await member.close();
  }
});

test('模型规划期间断开 GitLab，继续查询时重新读取权限和原文',async({page})=>{
  const client=page.request,key=randomUUID().slice(0,8);
  await post(client,'/api/accounts',{account:'change'+key,password:'private-test-password'});
  const {id}=await post(client,'/api/projects',{name:'查证期间撤权'}),root='/api/projects/'+id;
  const token='full-'+key,question='财务核对暗号写了什么？'+key;
  await post(client,root+'/repository',{repository:'team/collab'});
  await post(client,root+'/connection',{token});
  const hold='http://127.0.0.1:18082/hold-history';
  await client.put(hold,{data:{question}});
  try {
    const pending=post(client,root+'/questions',{question});
    await expect.poll(async()=>{
      const list=await (await client.get(root+'/conversations')).json();
      if(!list.length) return false;
      const chat=await (await client.get(root+'/conversations/'+list[0].id)).json();
      return chat.run.calls===1 && chat.answer.includes('银杏');
    },{timeout:15000}).toBe(true);
    await client.delete(root+'/connection');
    await client.delete(hold,{data:{question}});
    const done=await pending;
    expect(done.run.status).toBe('complete');
    await post(client,root+'/connection',{token});
    const reopened=await (await client.get(root+'/conversations/'+done.id)).json();
    expect(reopened.citations).toEqual([]);
    expect(reopened.answer).not.toContain('银杏');
  } finally {await client.delete(hold,{data:{question}});}
});

test('后台问题逐步通知，只有提问者能订阅，通知不包含证据正文',async({page,request})=>{
  const client=page.request,key=randomUUID().slice(0,8);
  const other={account:'other'+key,password:'private-test-password'};
  await post(client,'/api/accounts',{account:'stream'+key,password:other.password});
  await post(request,'/api/accounts',other);
  const {id}=await post(client,'/api/projects',{name:'查证进度'}),root='/api/projects/'+id;
  await post(client,root+'/members',{account:other.account});
  await acceptInvitation(request, root);
  await post(client,root+'/repository',{repository:'team/collab'});
  await post(client,root+'/connection',{token:'full-'+key});
  const question='财务核对暗号写了什么？'+key,hold='http://127.0.0.1:18082/hold-history';
  await client.put(hold,{data:{question}});
  try {
    const chat=await post(client,root+'/questions?background=true',{question});
    const url=root+'/conversations/'+chat.id+'/events';
    expect((await request.get(url)).status()).toBe(404);
    const events=client.get(url);
    await page.goto('/projects.html?project='+id+'&conversation='+chat.id);
    await expect(page.locator('#conversation')).toContainText('已检索可读原文',{timeout:10000});
    await client.delete(hold,{data:{question}});
    const stream=await (await events).text();
    expect(stream).toContain('event:progress');
    expect(stream).toContain('已检索可读原文');
    expect(stream).toContain('已核验回答及引用');
    expect(stream).not.toContain('银杏');
    await expect(page.locator('#conversation')).not.toContainText('待查事项');
    await expect(page.locator('#conversation')).toContainText('银杏');
  } finally {await client.delete(hold,{data:{question}});}
});
