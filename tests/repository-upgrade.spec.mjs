import { bindingHeaders, unbind } from './gitlab-confirmation.mjs';
import {test,expect} from '@playwright/test';
import {randomUUID} from 'node:crypto';
import {startApp,stop} from './runtime-app.mjs';

const setup=process.env.DELIVERY_PREVIOUS_JAR?'单仓库升级':'单仓库重启';
test(setup+'并再次启动后旧书签、审批、在办任务及冻结报告均可核实',async({browser},info)=>{
  test.setTimeout(120000);
  const baseURL='http://127.0.0.1:18189', repo='delivery/upgrade-'+randomUUID();
  const env={DELIVERY_JDBC_URL:'jdbc:h2:file:'+info.outputPath('upgrade')+';MODE=PostgreSQL;WRITE_DELAY=0',
    DELIVERY_DB_USER:'',DELIVERY_DB_PASSWORD:'',DELIVERY_MODEL_LIMIT:'1000'};
  const owner={account:'legacy',password:'old-password'},guest={account:'reader',password:'guest-password'};
  const page=await browser.newPage({baseURL}),api=page.request;
  const get=async url=>(await api.get(url)).json();
  async function post(url,data){
    const headers=url.includes('/gitlab/') ? await bindingHeaders(api) : {};
    const r=await api.post(url,{data,headers});
    expect(r.status(),await r.text()).toBe(200);
    return r.json();
  }
  let app;
  async function launch(jar) {
    if(app) await stop(app);
    app=startApp(18189,18174,{...env,MANUAL_TEST_JAR:jar || process.env.MANUAL_TEST_JAR});
    await expect.poll(async()=>(await api.get('/projects.html').catch(()=>null))?.status(),{timeout:30000}).toBe(200);
  }
  try {
    await launch(process.env.DELIVERY_PREVIOUS_JAR);
    await post('/api/accounts',guest);
    await post('/api/accounts',owner);
    const {id}=await post('/api/projects',{name:'旧项目'}),root='/api/projects/'+id;
    await post(root+'/members',{account:guest.account});
    await post(root+'/repository',{repository:repo});
    await post(root+'/connection',{token:'full-'+repo});
    const stage=stage=>api.post('http://127.0.0.1:18173/delivery-stage',{params:{repo,stage}});
    await stage('passed');
    const create=()=>post(root+'/tasks',{issue:17,mr:8,environment:'production'});
    const done=await create(),{revision,sha}=done.snapshots.at(-1);
    // The optional previous JAR predates explicit reads. Seed it with its own protocol.
    const data={revision,sha};
    if(done.responsibilityVersion!=null) {
      data.responsibilityVersion=done.responsibilityVersion;
      await post(root+'/tasks/'+done.id+'/read',data);
    }
    const frozen=await post(root+'/tasks/'+done.id+'/complete',data);
    const active=await create();
    const chat=await post(root+'/questions',{question:'生产环境失败后最多重试几次？',scope:{mr:8}});
    const citation=chat.citations.find(c=>c.path==='验收要求.md');
    expect(citation).toBeTruthy();
    const original=(await get(citation.href)).document;
    expect(original.reviews.length).toBeGreaterThan(0);
    const activeUrl=root+'/tasks/'+active.id;
    for(let i=0;i<2;i++) {
      await launch();
      await post('/api/account-session',owner);
      await expect.poll(async()=>(await get(root+'/connection')).repositoryId).toBeGreaterThan(0);
      expect(await get(root+'/tasks')).toHaveLength(2);
      expect((await get(root+'/connection')).legacyConnection).toBe(true);
      expect((await get(citation.href)).document).toEqual(original);
      await page.goto('/projects.html?'+new URLSearchParams({project:id,conversation:chat.id,evidence:citation.href.split('/').at(-1)}));
      await expect(page.locator('blockquote')).toContainText('重试 5 次');
      expect(await get(root+'/tasks/'+done.id)).toMatchObject({completed:true,snapshots:frozen.snapshots});
      if(i===0) {
        // Keep the head unchanged across upgrade so a changed SHA cannot mask old auto-read eligibility.
        const upgraded=await get(activeUrl);
        expect(upgraded).toMatchObject({read:false,canComplete:false,canRead:true});
        const legacy=await api.post(activeUrl+'/complete',{data:{revision,sha}});
        expect(legacy.status()).toBe(409);
        expect(await legacy.text()).toContain('重新加载');
        const exact={revision:upgraded.snapshots.at(-1).revision,sha,responsibilityVersion:upgraded.responsibilityVersion};
        expect((await api.post(activeUrl+'/complete',{data:exact})).status()).toBe(409);
        expect((await post(activeUrl+'/read',exact)).canComplete).toBe(true);
      } else {
        expect((await get(activeUrl)).read).toBe(true);
        await stage('new');
      }
      const current=await get(activeUrl);
      expect(current).toMatchObject({owner:owner.account,status:'IN_PROGRESS',target:{repository:repo,issue:17,mr:8}});
      expect(current.snapshots.at(-1).sha).toBe(i===0?sha:'d'.repeat(40));
      expect(current.read).toBe(i===0);
    }
    const other=await post('/api/projects',{name:'同仓库其他项目'});
    const second='/api/projects/'+other.id;
    await post(second+'/repository',{repository:repo});
    expect(await post(second+'/sync',{})).toMatchObject({connected:false,legacyConnection:false});
    // Reopen the frozen report and original approval timeline after migration and account change.
    await post(root+'/gitlab/token?migrate=true',{token:'pat-910'});
    await post(root+'/repositories',{repositoryIds:[31,32]});
    const checkOriginal=async()=>{
      expect((await get(root+'/repositories')).repositories).toHaveLength(3);
      expect((await get(citation.href)).document).toEqual(original);
      expect((await get(root+'/conversations/'+chat.id)).citations).toContainEqual(citation);
      expect(await get(root+'/tasks/'+done.id)).toMatchObject({completed:true,snapshots:frozen.snapshots});
      expect(await get(root+'/tasks/'+active.id)).toMatchObject({owner:owner.account,status:'IN_PROGRESS'});
    };
    await checkOriginal();
    expect((await unbind(api)).ok()).toBe(true);
    expect((await get(root+'/tasks/'+done.id)).snapshots).toEqual([]);
    expect((await api.get(citation.href)).status()).toBe(404);
    await post('/api/gitlab/token',{token:'pat-911'});
    await post('/api/account-session',owner);
    await checkOriginal();
    await post('/api/account-session',guest);
    await post(root+'/accept',{});
    expect((await api.get(citation.href)).status()).toBe(404);
    expect((await get(root+'/tasks/'+done.id)).snapshots).toEqual([]);
  } finally {if(app) await stop(app);await page.close();}
});

test('切换 GitLab 实例后，旧项目凭据和同号仓库内容均不可用',async({browser},info)=>{
  test.setTimeout(60000);
  const page=await browser.newPage({baseURL:'http://127.0.0.1:18189'}),api=page.request;
  const user={account:'legacy-reader',password:'test-password'};
  let app;
  async function launch(host) {
    if(app) await stop(app);
    app=startApp(18189,18174,{DELIVERY_JDBC_URL:'jdbc:h2:file:'+info.outputPath('instance')+';MODE=PostgreSQL;WRITE_DELAY=0',
      DELIVERY_DB_USER:'',DELIVERY_DB_PASSWORD:'',DELIVERY_GITLAB_URL:host});
    await expect.poll(async()=>(await api.get('/projects.html').catch(()=>null))?.status(),{timeout:20000}).toBe(200);
  }
  const post=async (url,data)=>{
    const response=await api.post(url,{data});
    expect(response.status()).toBe(200);
    return response.json();
  };
  try {
    await launch('http://127.0.0.1:18173');
    await post('/api/accounts',user);
    const root='/api/projects/'+(await post('/api/projects',{name:'旧实例'})).id;
    await post(root+'/repository',{repository:'team/pay'});
    expect((await post(root+'/connection',{token:randomUUID()})).connected).toBe(true);
    await launch('http://localhost:18173');
    await post('/api/account-session',user);
    expect(await (await api.get(root+'/connection')).json()).toMatchObject({repository:null,connected:false});
    expect(await (await api.get(root+'/repositories')).json()).toEqual({repositories:[],partial:true});
    expect((await (await api.get(root+'/search?q=重试')).json()).hits).toEqual([]);
  } finally {if(app) await stop(app);await page.close();}
});
