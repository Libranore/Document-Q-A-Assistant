import { fixturePolicy } from '../tests/model-policy.mjs'
import {test,expect} from '@playwright/test';
import {execFileSync} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import {delimiter} from 'node:path';

const manual='24a0e2f0-e1c1-4ef9-aae2-4758f4da91a0', chat='db9ea69a-0e02-4e32-b44d-0003b5eb1500';
const sha='c'.repeat(40), requirement='生产环境失败后最多重试 5 次。';
const bookmark='/?manual='+manual+'&conversation='+chat+'#ask';
const owner={account:'oncall',password:'release-fixture'}, outsider={account:'outside',password:'outside-fixture'};
const reader={account:'teammate',password:'member-fixture'};
const repo='delivery/recovery';

async function post(client,url,data) {
  const response=await client.post(url,{data});
  expect(response.status(),await response.text()).toBe(200);
  return response.json();
}

function deployment(info) {
  const prefix='recovery-'+randomUUID().slice(0,8);
  const stable=process.env.DELIVERY_IMAGE;
  if(!stable) throw Error('Set DELIVERY_IMAGE to the locally built release image');
  const env={...process.env,COMPOSE_FILE:['compose.yaml','tests-release/compose.yaml'].join(delimiter),
    DRILL_LEGACY_VOLUME:prefix+'-legacy',DELIVERY_IMAGE:stable,DELIVERY_PORT:process.env.DRILL_PORT || '18928',
    DELIVERY_DB_PASSWORD:randomBytes(24).toString('hex'),DELIVERY_TOKEN_KEY:randomBytes(32).toString('base64'),
    DELIVERY_GITLAB_URL:'http://127.0.0.1:18173',...fixturePolicy, MANUAL_MODEL_URL:'http://127.0.0.1:18082/v1/chat/completions',
    DELIVERY_OAUTH_CLIENT_ID:'fixture',DELIVERY_OAUTH_CLIENT_SECRET:'local-only',
    DELIVERY_OAUTH_REDIRECT_URI:'http://127.0.0.1:'+(process.env.DRILL_PORT || '18928')+'/api/gitlab/callback',
    WORKBENCH_ENABLED:'true',MANUAL_MODEL_NAME:'test-model',MANUAL_MODEL_KEY:'test-only'};
  const run=(cmd,args,options={})=>execFileSync(cmd,args,{env,encoding:'utf8',stdio:['pipe','pipe','pipe'],...options}).trim();
  const docker=(...args)=>run('docker',args), compose=(...args)=>docker('compose',...args);
  const projects=new Set();
  const select=name=>{env.COMPOSE_PROJECT_NAME=prefix+'-'+name;projects.add(env.COMPOSE_PROJECT_NAME);};
  const legacy=prefix+'-h2',broken=prefix+':broken';
  const archive=info.outputPath('release.dump');
  const recover=op=>run('sh',['ops/recovery.sh',op,archive]);
  const up=()=>compose('up','-d','--wait','--wait-timeout','75');
  const imageId=name=>docker('image','inspect','--format','{{.Id}}',name);
  const releaseId=imageId(stable);
  const previous=process.env.DELIVERY_PREVIOUS_IMAGE;
  const previousId=previous && imageId(previous);
  if(previousId===releaseId) throw Error('Cross-version drill requires two distinct images');
  // Pin the release build locally even if the public release tag is moved during the upgrade.
  const pinned=prefix+':stable';
  docker('tag',releaseId,pinned);env.DELIVERY_IMAGE=pinned;
  return {
    releaseId,previousId,select,up,compose,recover,
    usePrevious(){
      // Only run the old reader on a disposable clone of the backup with the new UI disabled.
      // A pre-cutover reader may still serve the manual at /. Probe its project page.
      const override=info.outputPath('reader.json');
      const probe="import urllib.request as u; u.urlopen('http://127.0.0.1:8088/projects.html',timeout=3).close()";
      writeFileSync(override,JSON.stringify({services:{app:{healthcheck:{test:['CMD','python','-c',probe]}}}}));
      env.COMPOSE_FILE+=delimiter+override;
      docker('tag',previousId,prefix+':reader');
      env.DELIVERY_IMAGE=prefix+':reader';
      env.WORKBENCH_ENABLED='false';
    },
    disable(){
      // The fixtures share the app network namespace. Release it before recreating the app.
      compose('rm','-s','-f','fixtures');
      env.WORKBENCH_ENABLED='false';
      up();
    },
    baseURL:'http://127.0.0.1:'+env.DELIVERY_PORT,
    async legacy(){
      docker('create','--name',legacy,'--user','0','-v',env.DRILL_LEGACY_VOLUME+':/seed',
        '-e','SPRING_DATASOURCE_URL=jdbc:h2:file:/seed/manuals',
        '-e','SPRING_SQL_INIT_SCHEMA_LOCATIONS=file:/tmp/old.sql,classpath:schema.sql',
        '-e','SPRING_SQL_INIT_ENCODING=UTF-8',pinned);
      docker('cp','tests/legacy-workspace.sql',legacy+':/tmp/old.sql');docker('start',legacy);
      await expect.poll(()=>{
        try {return docker('exec',legacy,'python','-c',
          "import json,urllib.request;print(len(json.load(urllib.request.urlopen('http://localhost:8088/api/manuals'))))");}
        catch{return '';}
      },{timeout:30000}).toBe('2');
      expect(docker('exec',legacy,'python','-c',
        "import urllib.request as u;print('/workspace.js' in u.urlopen('http://localhost:8088/workbench/').read().decode())")).toBe('True');
      docker('stop',legacy);
    },
    counts(){
      const sql="select format('select %L, count(*) from %I.%I',tablename,schemaname,tablename) from pg_tables where schemaname='public' order by tablename\n\\gexec\n";
      return run('docker',['compose','exec','-T','db','psql','-XAt','-v','ON_ERROR_STOP=1','-U','delivery','-d','delivery'],{input:sql});
    },
    stage(stage){
      const url='http://127.0.0.1:18173/delivery-stage?'+new URLSearchParams({repo,stage});
      compose('exec','-T','fixtures','node','-e',"fetch(process.argv[1],{method:'POST'}).then(r=>{if(!r.ok)process.exit(1)})",url);
    },
    breakUpgrade(){
      compose('rm','-s','-f','fixtures');
      const dockerfile=[
        'FROM '+pinned,
        'RUN echo "create table upgrade_probe(revision integer);" > /tmp/upgrade.sql',
        'ENV SPRING_SQL_INIT_DATA_LOCATIONS=file:/tmp/upgrade.sql',
        'ENV DELIVERY_INQUIRY_LEASE_MS=1',
      ].join('\n')+'\n';
      run('docker',['build','-t',broken,'-'],{input:dockerfile});
      env.DELIVERY_IMAGE=broken;
      try {
        expect(()=>compose('up','-d','--wait','--wait-timeout','35','app')).toThrow();
        expect(compose('logs','--no-color','app')).toContain('delivery.inquiry-lease-ms must be at least 1000');
        expect(compose('exec','-T','db','psql','-XAt','-U','delivery','-d','delivery','-c',
          "select to_regclass('public.upgrade_probe')")).toBe('upgrade_probe');
      } finally {env.DELIVERY_IMAGE=pinned;}
    },
    cleanup(){
      // Release the legacy generator's volume reference before Compose removes the volume.
      try{docker('rm','-f',legacy);}catch{/* Setup may not have created the generator. */}
      for(const project of projects) {
        env.COMPOSE_PROJECT_NAME=project;
        compose('down','--volumes','--remove-orphans');
      }
      docker('volume','rm',env.DRILL_LEGACY_VOLUME);
      for(const image of [broken,pinned,prefix+':reader'])
        try{docker('image','rm',image);}catch{/* An earlier setup step may have failed. */}
    },
  };
}

async function seed(browser,d) {
  const session=await browser.newContext({baseURL:d.baseURL});
  const api=session.request;
  try {
    await post(api,'/api/accounts',owner);
    expect(await (await api.get('/api/manuals')).json()).toHaveLength(2);
    const upload=await api.post('/api/manuals/'+manual+'/versions',{multipart:{file:{
      name:'支付更新版.md',mimeType:'text/markdown',buffer:Buffer.from('# 支付更新版\n\n支付回调最多重试 7 次。')}}});
    expect(upload.status()).toBe(201);
    await expect.poll(async()=>(await (await api.get('/api/manuals/'+manual)).json()).latestAvailableVersion?.number).toBe(2);
    const {id}=await post(api,'/api/projects',{name:'恢复演练'}), root='/api/projects/'+id;
    await post(api,root+'/repository',{repository:repo});await post(api,root+'/connection',{token:'full-recovery'});
    const create=()=>post(api,root+'/tasks',{issue:17,mr:8,environment:'production'});
    d.stage('passed');
    const done=await create(), snapshot=done.snapshots.at(-1);
    const data={responsibilityVersion:done.responsibilityVersion,revision:snapshot.revision,sha:snapshot.sha};
    await post(api,root+'/tasks/'+done.id+'/read',data);
    const finished=await post(api,root+'/tasks/'+done.id+'/complete',data);
    expect(finished.completed).toBe(true);
    d.stage('initial');
    const pending=await create();
    const shared=await post(api,root+'/questions',{question:'上线了吗？',scope:{mr:8}});
    await post(api,'/api/accounts',reader);
    await post(api,'/api/account-session',owner);
    await post(api,root+'/members',{account:reader.account});
    await post(api,'/api/account-session',reader);
    await post(api,root+'/accept',{});
    await post(api,'/api/accounts',outsider);
    return {root,id,done:done.id,pending:pending.id,links:finished.snapshots.at(-1).items[0].evidence.map(e=>e.url),shared:shared.id};
  } finally {await session.close();}
}

async function verify(browser,d,f) {
  const member=await browser.newContext({baseURL:d.baseURL}),other=await browser.newContext({baseURL:d.baseURL});
  try {
    const api=member.request;
    await post(api,'/api/account-session',owner);
    await post(other.request,'/api/account-session',outsider);
    for(const url of [f.root+'/tasks/'+f.done,f.root+'/conversations/'+f.shared,'/api/conversations/'+chat,'/api/manuals/'+manual+'/versions/1/source/2'])
      expect((await other.request.get(url)).status()).toBe(404);
    const guest=await other.newPage();await guest.goto('/projects.html?project='+f.id);
    await expect(guest.locator('#error')).toContainText('无权查看');
    await expect(guest.locator('#taskReport')).not.toContainText(requirement);
    await post(other.request,'/api/account-session',reader);
    expect((await other.request.get(f.root)).status()).toBe(200);
    expect((await other.request.get(f.root+'/conversations/'+f.shared)).status()).toBe(404);
    expect((await other.request.get('/api/conversations/'+chat)).status()).toBe(404);
    const limited=await (await other.request.get(f.root+'/tasks/'+f.done)).json();
    expect(limited.snapshots).toEqual([]);
    expect(JSON.stringify(limited)).not.toContain(requirement);
    await guest.reload();
    await guest.locator('#taskHistory li').filter({hasText:'已完成'}).getByRole('button').click();
    await expect(guest.locator('#taskReport')).toContainText('当前没有可读的交付依据');
    const manuals=await (await api.get('/api/manuals')).json();
    expect(manuals).toHaveLength(2);
    const restored=manuals.find(m=>m.id===manual);
    expect(restored.latestAvailableVersion.number).toBe(2);
    expect(restored.versions.map(v=>v.number)).toEqual([2,1]);
    const turns=await (await api.get('/api/conversations/'+chat)).json();
    const citation=turns[0].events.find(e=>e.type==='supported').item.citation;
    expect(citation).toMatchObject({manualId:manual,position:2,start:8,end:16});
    const source=await (await api.get('/api/manuals/'+manual+'/versions/1/source/2')).json();
    expect(source.text.slice(source.passageStart+citation.start,source.passageStart+citation.end)).toBe('最多重试 3 次');
    const page=await member.newPage();
    await page.goto(bookmark);await page.getByRole('region',{name:'回答',exact:true}).getByRole('link').first().click();
    await expect(page.locator('mark')).toHaveText('最多重试 3 次');
    const task=f.root+'/tasks/';
    const finished=await (await api.get(task+f.done)).json();
    expect(finished.completed).toBe(true);
    expect(finished.read).toBe(true);
    expect(finished.snapshots.at(-1).sha).toBe(sha);
    expect(finished.snapshots.at(-1).items[0].evidence.map(e=>e.url)).toEqual(f.links);
    const pending=await (await api.get(task+f.pending)).json();
    expect(pending.snapshots.at(-1).items[0]).toMatchObject({approval:'已获批',test:'待测试',todo:'补测'});
    expect((await api.post(task+f.pending+'/complete',{data:{}})).status()).toBe(409);
    await page.goto('/projects.html?project='+f.id);
    await page.locator('#taskHistory li').filter({hasText:'已完成'}).getByRole('button').click();
    await expect(page.locator('#taskReport details[open]')).toContainText(sha);
    await expect(page.locator('#taskReport a').filter({hasText:'return retries < 5;'}).first()).toHaveAttribute('href',f.links.find(l=>l.includes('Retry.java')));
    await page.locator('#taskList li').filter({hasText:'进行中'}).getByRole('button').click();
    await expect(page.locator('#taskReport')).toContainText('补测');
    d.stage('passed');await page.getByRole('button',{name:'重新核对'}).click();
    await expect(page.locator('#taskReport details[open]')).toContainText('通过');
    const active=task+f.pending;
    const latest=await (await api.get(active)).json();
    expect(latest).toMatchObject({read:false,canComplete:false,canRead:true});
    const {sha:head,revision}=latest.snapshots.at(-1);
    expect((await api.post(active+'/complete',{data:{sha:head,revision,responsibilityVersion:latest.responsibilityVersion}})).status()).toBe(409);
    await page.getByRole('button',{name:'我已阅读最新完整报告'}).click();
    await page.getByRole('button',{name:'完成交付任务'}).click();
    await page.getByRole('button',{name:'确认完成',exact:true}).click();
    await expect(page.locator('#taskReport h3')).toContainText('已完成');
    expect((await (await api.get(task+f.pending)).json()).completed).toBe(true);
    // Registration on the restored instance cannot claim the old workspace a second time.
    await post(other.request,'/api/accounts',{account:'afterrestore',password:'restore-fixture'});
    expect(await (await other.request.get('/api/manuals')).json()).toEqual([]);
  } finally {await member.close();await other.close();}
}

test('从发布备份恢复到新实例并在升级失败后回退',async({browser},info)=>{
  const d=deployment(info),timings={};
  try {
    d.select('source');await d.legacy();d.up();
    const f=await seed(browser,d);
    const home=await browser.newPage({baseURL:d.baseURL});
    try {
      const api=home.request;
      await post(api,'/api/account-session',owner);
      await home.goto('/');
      await expect(home).toHaveURL(/\/workbench\/$/);
      await expect(home.getByRole('heading',{name:'个人简报'})).toBeVisible();
      const target='/workbench/p/'+f.id;
      const auth=await post(api,'/api/gitlab/authorize?returnTo='+encodeURIComponent(target),{});
      const state=new URL(auth.url).searchParams.get('state');
      expect(state).toBeTruthy();
      const callback=await api.get('/api/gitlab/callback',{params:{state,error:'access_denied'},maxRedirects:0});
      expect(callback.status()).toBe(303);
      expect(callback.headers().location).toBe(target+'?oauth=cancelled');
    } finally {await home.close();}

    d.compose('stop','fixtures','app');
    const counts=d.counts();
    d.recover('backup');
    for(const phase of ['restore','rollback']){
      if(phase==='rollback') {d.select('source');d.breakUpgrade();d.compose('stop','app');}
      d.select(phase);
      const begin=Date.now();
      d.recover('restore');
      expect(d.counts()).toBe(counts);
      expect(()=>d.recover('restore')).toThrow(/empty target database/);
      d.up();
      timings[phase+'ReadyMs']=Date.now()-begin;
      expect(d.counts()).toBe(counts);
      if(phase==='rollback'){
        d.disable();
        const old=await browser.newPage({baseURL:d.baseURL});
        try {
          await old.goto('/workbench/');
          await expect(old).toHaveURL(/\/projects\.html$/);
          await expect(old.getByLabel('密码',{exact:true})).toBeVisible();
        } finally {await old.close();}
      }
      await verify(browser,d,f);
      timings[phase+'VerifiedMs']=Date.now()-begin;
      d.compose('stop','fixtures','app');
    }
    if(d.previousId){
      d.select('previous');
      d.usePrevious();
      d.recover('restore');
      expect(d.counts()).toBe(counts);
      d.up();
      const old=await browser.newPage({baseURL:d.baseURL});
      try {
        const api=old.request;
        await post(api,'/api/account-session',owner);
        await old.goto(bookmark);
        await old.getByRole('region',{name:'回答',exact:true}).getByRole('link').first().click();
        await expect(old.locator('mark')).toHaveText('最多重试 3 次');
        const task=f.root+'/tasks/';
        const frozen=await (await api.get(task+f.done)).json();
        expect(frozen.completed).toBe(true);
        expect(frozen.snapshots.at(-1).sha).toBe(sha);
        d.stage('passed');
        const current=await (await api.get(task+f.pending)).json();
        expect(current).toMatchObject({read:false,canComplete:false,canRead:true});
        const {revision,sha:head}=current.snapshots.at(-1);
        const data={revision,sha:head,responsibilityVersion:current.responsibilityVersion};
        expect((await api.post(task+f.pending+'/complete',{data})).status()).toBe(409);
      } finally {await old.close();}
    }
    const result={releaseId:d.releaseId,previousId:d.previousId??null,...timings,tables:counts.split('\n').length,counts};
    writeFileSync(info.outputPath('recovery.json'),JSON.stringify(result,null,2));
    console.log('Recovery drill',timings);
  } finally {d.cleanup();}
});
