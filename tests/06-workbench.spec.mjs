import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, writeFileSync } from 'node:fs';
import { delimiter, resolve } from 'node:path';
import { startApp, stop } from './runtime-app.mjs';
import { startRedis } from './redis-server.mjs';

async function post(api,url,data) {
  const response=await api.post(url,{data});
  expect(response.status(),await response.text()).toBe(200);
  return response.json();
}
const register=api=>post(api,'/api/accounts',{account:'lib-'+randomUUID(),password:'synthetic-only'});
const file=(name,text)=>({name,mimeType:'text/markdown',buffer:Buffer.from(text)});

async function upload(api,manual,name,text) {
  const path='/api/manuals'+(manual?'/'+manual+'/versions':'');
  const result=await api.post(path,{multipart:{file:file(name,text)}});
  expect(result.status()).toBe(201);
  const {id,versions}=await result.json();
  await expect.poll(async()=> (await (await api.get('/api/manuals/'+id)).json()).latestAvailableVersion?.number,
    {timeout:10000}).toBe(versions[0].number);
  return id;
}

test('只公开选定的改名版与原文，不泄露私人首版文件名、后续版本或会话',async({page,request})=>{
  const api=page.request;
  const identity=await register(api);
  const viewer=await register(request);
  const project=await post(api,'/api/projects',{name:'项目资料'});
  const root='/api/projects/'+project.id;
  await post(api,root+'/members',{account:viewer.account});
  const manual=await upload(api,null,'私人首版.md','私人甲');
  await upload(api,manual,'内部草稿.md','内部乙');
  await upload(api,manual,'支付规则.md','周三发布');
  const input={manual,version:3};
  const first=await post(api,root+'/shares',input);
  expect((await post(api,root+'/shares',input)).id).toBe(first.id);
  await upload(api,manual,'尚未发布.md','私人丁');
  const doc=root+'/documents/'+first.id;
  expect((await request.get(doc+'/versions/3')).status()).toBe(404);
  await post(request,root+'/accept',{});
  const visible=await (await request.get(root+'/documents')).json();
  expect(visible).toMatchObject([{filename:'支付规则.md',version:3,sharedPersonal:true}]);
  expect(await (await request.get(doc+'/versions')).json()).toEqual([{number:3,filename:'支付规则.md'}]);
  expect((await (await request.get(doc+'/versions/3')).json()).text).toBe('周三发布');
  expect((await request.get(doc+'/versions/4')).status()).toBe(404);
  expect((await request.get('/api/manuals/'+manual+'/versions/3/source')).status()).toBe(404);
  expect((await request.post(root+'/shares',{data:input})).status()).toBe(404);
  expect(await (await request.get(root+'/conversations')).json()).toEqual([]);
  expect((await api.get('/api/manuals',{headers:{'X-Session-Generation':'stale'}})).status()).toBe(409);
  const headers={'X-Session-Generation':identity.generation,Origin:'https://outside.invalid'};
  expect((await api.post(root+'/shares',{headers,data:{manual,version:4}})).status()).toBe(403);
  expect((await request.get(doc+'/versions/3')).headers()['cache-control']).toContain('no-store');
  expect((await api.delete(root+'/members/'+viewer.account)).ok()).toBe(true);
  expect((await request.get(doc+'/versions')).status()).toBe(404);
  expect((await request.get(doc+'/versions/3')).status()).toBe(404);
});

const button=(page,name)=>page.getByRole('button',{name,exact:true});

test('版本查询首次验权后移除或重邀成员，旧响应不返回新版文件名和版本号',async({playwright},info)=>{
  test.setTimeout(90000);
  const jar=info.outputPath('barrier.jar'), classes='BOOT-INF/classes';
  copyFileSync(resolve(process.env.MANUAL_TEST_JAR || 'target/manual-workspace-0.1.0.jar'),jar);
  const run=(cmd,...args)=>execFileSync(cmd,args,{cwd:info.outputDir,windowsHide:true});
  run('jar','xf',jar,'BOOT-INF/lib',classes);
  run('javac','-encoding','UTF-8','-cp',classes+delimiter+'BOOT-INF/lib/*','-d',classes,resolve('tests/VersionBarrier.java'));
  run('jar','uf',jar,classes+'/local/workspace/delivery/VersionBarrier.class');
  const redis=startRedis(18864);
  const app=startApp(18863,18864,{MANUAL_TEST_JAR:jar,VERSION_BARRIER:info.outputDir,
    DELIVERY_JDBC_URL:'jdbc:h2:mem:versions;MODE=PostgreSQL;DB_CLOSE_DELAY=-1'});
  const baseURL='http://127.0.0.1:18863';
  const owner=await playwright.request.newContext({baseURL});
  const reader=await playwright.request.newContext({baseURL});
  try {
    await expect.poll(async()=> (await owner.get('/projects.html').catch(()=>null))?.status(),{timeout:30000}).toBe(200);
    await register(owner);
    const {account}=await register(reader);
    const root='/api/projects/'+(await post(owner,'/api/projects',{name:'并发撤权'})).id;
    const join=async()=>{
      await post(owner,root+'/members',{account});
      await post(reader,root+'/accept',{});
    };
    await join();
    const manual=await upload(owner,null,'已发布.md','第一版');
    const publish=version=>post(owner,root+'/shares',{manual,version});
    const entry=await publish(1);
    const doc=root+'/documents/'+entry.id;
    const url=doc+'/versions';
    const personal=await upload(reader,null,'仅本人.md','不得跨代共享');
    await post(owner,root+'/folders',{name:'归档区'});
    await upload(owner,manual,'保持私有.md','第二版');
    for(const [step,version] of [['removed',3],['rejoined',4]]) {
      const filename='移除后发布'+version+'.md';
      await upload(owner,manual,filename,'合成资料');
      const previous=(await (await reader.get(root)).json()).membershipRevision;
      const operations=[
        ['versions',url], ['documents',root+'/documents'], ['body',url+'/'+version], ['folders',root+'/folders'],
        ['create',root+'/folders',{name:'迟到目录'+step}],
        ['upload',root+'/documents',{filename:'迟到上传.md',text:'不应写入'}],
        ['move',doc+'/folder',{name:'归档区'},'PUT'],
        ['share',root+'/shares',{manual:personal,version:1}],
      ];
      const pending=operations.map(([key,path,data,method])=>reader.fetch(path,{
        method:method ?? (data?'POST':'GET'), data, headers:{'X-Test-Barrier':step+'-'+key},
      }));
      try {
        await expect.poll(()=>operations.every(([key])=>existsSync(info.outputPath(step+'-'+key+'.ready')))).toBe(true);
        expect((await owner.delete(root+'/members/'+account)).ok()).toBe(true);
        expect((await reader.get(root+'/folders')).status()).toBe(404);
        await post(owner,root+'/folders',{name:'新目录'+step});
        await publish(version);
        if(step==='rejoined') await join();
      } finally {
        for(const [key] of operations) writeFileSync(info.outputPath(step+'-'+key+'.release'),'');
      }
      for(const [index,response] of (await Promise.all(pending)).entries()) {
        const label=step+' '+operations[index][0];
        expect.soft(response.status(),label).toBe(step==='removed'?404:409);
        expect.soft(await response.text(),label).not.toMatch(/"number"|"version"|"filename"|"text"|移除后发布|合成资料|新目录/);
      }
      if(step==='removed') await join();
      const folders=await (await owner.get(root+'/folders')).json();
      expect.soft(folders).not.toContain('迟到目录'+step);
      expect(folders).toContain('新目录'+step);
      // A stale form can reach the server only after the new invitation was accepted.
      const stale=await reader.post(root+'/shares',{data:{manual:personal,version:1},
        headers:{'X-Membership-Revision':previous}});
      expect.soft(stale.status()).toBe(409);
      for(const api of [owner,reader]) {
        expect.soft(await (await api.get(root+'/documents')).json()).toMatchObject([{version,filename,folder:null}]);
        expect((await (await api.get(url+'/'+version)).json()).text).toBe('合成资料');
        const rows=await (await api.get(url)).json();
        expect(rows[0]).toEqual({number:version,filename});
        expect(rows.map(row=>row.number)).toEqual(version===3?[3,1]:[4,3,1]);
      }
    }
    expect((await post(reader,root+'/shares',{manual:personal,version:1})).filename).toBe('仅本人.md');
  } finally {
    await owner.dispose();
    await reader.dispose();
    await stop(app);
    await stop(redis);
  }
});

test('工作台指定版本共享、归档与项目目录整理，失去成员资格时遮蔽原文',async({page,request},info)=>{
  test.setTimeout(60000);
  await register(request);
  const viewer=await register(page.request);
  const project=await post(request,'/api/projects',{name:'发布指南'});
  const root='/api/projects/'+project.id;
  await post(request,root+'/members',{account:viewer.account});
  await post(page.request,root+'/accept',{});
  const library='/workbench/p/'+project.id+'?view=library';
  await page.goto('/workbench/');
  await page.getByRole('link',{name:'个人资料'}).click();
  await button(page,'上传资料').click();
  const dialog=page.getByRole('dialog');
  await dialog.getByLabel('Markdown 文件').setInputFiles(file('窗口.md','仅限本人'));
  await button(dialog,'确认上传').click();
  await expect(page.getByText('默认提问 V1')).toBeVisible();
  await button(page,'上传新版').click();
  await dialog.getByLabel('Markdown 文件').setInputFiles(file('公示.md','周一更新'));
  await button(dialog,'确认上传').click();
  await expect(page.getByText('默认提问 V2')).toBeVisible();
  await button(page,'版本记录').click();
  await button(page,'归档 V1').click();
  await expect(page.getByText('已归档')).toBeVisible();
  await button(page,'查看 V1 原文').click();
  await expect(dialog).toContainText('仅限本人');
  await page.keyboard.press('Escape');
  await button(page,'共享 V2').click();
  await dialog.getByLabel('目标项目').selectOption(project.id);
  await expect(dialog).toContainText('公示.md');
  await button(dialog,'确认共享 V2').click();
  await expect(page.getByRole('status')).toContainText('已共享 V2');
  await page.screenshot({path:info.outputPath('personal.png')});
  await page.goto(library);
  await expect(page.getByRole('heading',{name:'公示.md'})).toBeVisible();
  await button(page,'新建目录').click();
  await dialog.getByLabel('目录名称').fill('发布窗口');
  await button(dialog,'确认创建').click();
  await page.getByLabel('公示.md 所在目录').selectOption('发布窗口');
  await expect(page.getByRole('status')).toContainText('已移动');
  await page.reload();
  await expect(page.getByLabel('公示.md 所在目录')).toHaveValue('发布窗口');
  await button(page,'版本记录').click();
  await button(page,'查看 V2 原文').click();
  await expect(dialog).toContainText('周一更新');
  await page.keyboard.press('Escape');
  await button(page,'上传资料').click();
  await dialog.getByLabel('Markdown 文件').setInputFiles(file('部署.md','第一版'));
  await button(dialog,'确认上传').click();
  await button(page,'上传新版').click();
  await dialog.getByLabel('Markdown 文件').setInputFiles(file('部署更新.md','第二版'));
  await button(dialog,'确认上传').click();
  await expect(page.getByRole('heading',{name:'部署更新.md'})).toBeVisible();
  await page.screenshot({path:info.outputPath('project.png')});
  await button(page,'查看 V2 原文').click();
  await expect(dialog).toContainText('周一更新');
  const personal=await page.context().newPage();
  await personal.goto('/workbench/?view=library');
  await button(personal,'版本记录').click();
  await button(personal,'共享 V2').click();
  await personal.getByLabel('目标项目').selectOption(project.id);
  await expect(personal.getByLabel('共享目录')).toContainText('发布窗口');
  expect((await request.delete(root+'/members/'+viewer.account)).ok()).toBe(true);
  await expect(personal.locator('body')).not.toContainText('发布窗口',{timeout:7000});
  await expect(personal.locator('body')).not.toContainText('发布指南');
  await personal.close();
  await page.bringToFront();
  await expect(page.locator('body')).not.toContainText('周一更新');
  await expect(page.locator('body')).not.toContainText('公示.md');
  await expect(page.locator('body')).not.toContainText('发布指南');
  expect((await request.get(root+'/documents')).status()).toBe(200);
});

test('旧邀请的撤回操作不能影响重新加入后仍在共享的指定版',async({page,request})=>{
  const api=page.request;
  await register(request);
  const {account}=await register(api);
  const root='/api/projects/'+(await post(request,'/api/projects',{name:'核对撤回'})).id;
  const join=async()=>{
    await post(request,root+'/members',{account});
    return (await post(api,root+'/accept',{})).membershipRevision;
  };
  const before=await join();
  const manual=await upload(api,null,'共享说明.md','指定版');
  const {id}=await post(api,root+'/shares',{manual,version:1});
  expect((await request.delete(root+'/members/'+account)).ok()).toBe(true);
  const current=await join();
  expect(current).not.toBe(before);
  const withdraw=revision=>api.delete(root+'/shares/'+id+'/versions/1',{
    headers:{'X-Confirm-Version':'1','X-Membership-Revision':revision},
  });
  expect((await withdraw(before)).status()).toBe(409);
  const source=root+'/documents/'+id+'/versions/1';
  expect((await request.get(source)).status()).toBe(200);
  expect((await withdraw(current)).status()).toBe(204);
  expect((await request.get(source)).status()).toBe(404);
});

test('先发布 V3 再补 V1 不移动目录，V2 保持私有',async({page})=>{
  test.setTimeout(60000);
  const api=page.request;
  await register(api);
  const {id}=await post(api,'/api/projects',{name:'版本窗口'});
  const root='/api/projects/'+id;
  const manual=await upload(api,null,'初稿.md','首版说明');
  await upload(api,manual,'内部.md','尚未发布');
  await upload(api,manual,'新版.md','本次发布');
  const folder='发布窗口';
  await post(api,root+'/folders',{name:folder});
  const entry=await post(api,root+'/shares',{manual,version:3,folder});
  for(let i=0;i<2;i++) expect((await post(api,root+'/shares',{manual,version:1})).id).toBe(entry.id);
  expect(await (await api.get(root+'/documents')).json()).toMatchObject([{id:entry.id,version:3,filename:'新版.md',folder}]);
  const versions=root+'/documents/'+entry.id+'/versions';
  expect(await (await api.get(versions)).json()).toEqual([{number:3,filename:'新版.md'},{number:1,filename:'初稿.md'}]);
  expect((await api.get(versions+'/2')).status()).toBe(404);
  await page.goto('/workbench/p/'+id+'?view=library');
  await expect(page.getByLabel('新版.md 所在目录')).toHaveValue(folder);
  await button(page,'版本记录').click();
  await expect(button(page,'查看 V2 原文')).toHaveCount(0);
  for(const [number,text] of [[3,'本次发布'],[1,'首版说明']]) {
    expect((await (await api.get(versions+'/'+number)).json()).text).toBe(text);
    await button(page,'查看 V'+number+' 原文').click();
    await expect(page.getByRole('dialog')).toContainText(text);
    await page.keyboard.press('Escape');
  }
});

for(const mode of ['迟到原文','移除再加入','复核挂起']) test('项目资料 · '+mode,async({page,request})=>{
  await register(request);
  const {account}=await register(page.request);
  const {id}=await post(request,'/api/projects',{name:'资料核对'});
  const root='/api/projects/'+id;
  const join=async()=>{
    await post(request,root+'/members',{account});
    await post(page.request,root+'/accept',{});
  };
  await join();
  const doc=await post(request,root+'/documents',{filename:'内部资料.md',text:'合成的项目内容'});
  const path=root+'/documents/'+doc.id+'/versions/1';
  const member=async()=> (await (await page.request.get(root)).json()).membershipRevision;
  const before=await member();
  await page.goto('/workbench/p/'+id+'?view=library');
  await button(page,'版本记录').click();
  const dialog=page.getByRole('dialog');
  let ready;
  const blocked=new Promise(resolve=>ready=resolve);
  if(mode==='迟到原文') await page.route(u=>u.pathname===path,async route=>{
    const response=await route.fetch(); ready({response,route});
  },{times:1});
  await button(page,'查看 V1 原文').click();
  if(mode!=='迟到原文') await expect(dialog).toContainText('合成的项目内容');
  const held=mode==='迟到原文'?await blocked:null;
  if(held) expect(held.response.status()).toBe(200);
  let resume;
  const wait=new Promise(resolve=>resume=resolve);
  await page.route(u=>u.pathname==='/api/projects',async route=>{await wait;await route.continue().catch(()=>{});});
  try {
    expect((await request.delete(root+'/members/'+account)).ok()).toBe(true);
    expect((await page.request.get(path)).status()).toBe(404);
    if(held) {
      await page.evaluate(()=>{
        window.exposed=false;
        new MutationObserver(records=>{
          for(const r of records) for(const n of r.addedNodes)
            if(n.textContent.includes('合成的项目内容')) window.exposed=true;
        }).observe(document.body,{subtree:true,childList:true});
      });
      await held.route.fulfill({response:held.response});
      resume();
      await expect(page.getByRole('alert').first()).toBeVisible({timeout:7500});
      expect(await page.evaluate(()=>window.exposed)).toBe(false);
    } else if(mode==='移除再加入'){
      await join();
      const after=await member();
      expect(before).not.toBe(after);
      const refreshed=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/projects');
      resume();
      const rows=await (await refreshed).json();
      expect(rows.find(p=>p.id===id).membershipRevision).toBe(after);
    } else {
      await expect(page.locator('body')).not.toContainText('合成的项目内容',{timeout:8500});
    }
    await expect(page.locator('body')).not.toContainText('合成的项目内容',{timeout:1200});
  } finally {resume();}
  if(mode==='移除再加入'){
    await button(page,'版本记录').click();
    await button(page,'查看 V1 原文').click();
    await expect(dialog).toContainText('合成的项目内容');
  } else await expect(page.locator('body')).not.toContainText('合成的项目内容',{timeout:5000});
});

test('个人共享弹窗不能把旧确认带入重新加入的项目',async({page,request})=>{
  test.setTimeout(60000);
  await register(request);
  const {account}=await register(page.request);
  const {id}=await post(request,'/api/projects',{name:'共享目标'});
  const root='/api/projects/'+id;
  const join=async()=>{
    await post(request,root+'/members',{account});
    await post(page.request,root+'/accept',{});
  };
  await join();
  await upload(page.request,null,'待确认.md','重新确认后才共享');
  await page.goto('/workbench/?view=library');
  const share=async()=>{
    await button(page,'共享 V1').click();
    await page.getByLabel('目标项目').selectOption(id);
    await expect(button(page,'确认共享 V1')).toBeEnabled();
  };
  await button(page,'版本记录').click();
  await share();
  // Keep the old form open until the user submits, before the next poll can see the change.
  let resume;
  const wait=new Promise(resolve=>resume=resolve);
  await page.route(u=>u.pathname==='/api/projects',async route=>{await wait;await route.continue().catch(()=>{});});
  try {
    expect((await request.delete(root+'/members/'+account)).ok()).toBe(true);
    await join();
    const response=page.waitForResponse(r=>r.url().endsWith(root+'/shares'));
    await button(page,'确认共享 V1').click();
    expect((await response).status()).toBe(409);
    expect(await (await request.get(root+'/documents')).json()).toEqual([]);
  } finally {resume();}
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await button(page,'版本记录').click();
  await share();
  await button(page,'确认共享 V1').click();
  await expect(page.getByRole('status')).toContainText('已共享 V1');
  expect(await (await request.get(root+'/documents')).json()).toMatchObject([{filename:'待确认.md'}]);
});

test('项目复核挂起时保留个人手册，隐藏项目和共享操作',async({page},info)=>{
  const api=page.request;
  await register(api);
  await post(api,'/api/projects',{name:'暂不可确认的项目'});
  await upload(api,null,'个人手册.md','个人原文未受影响');
  await page.goto('/workbench/?view=library');
  await button(page,'版本记录').click();
  await expect(button(page,'共享 V1')).toBeVisible();
  let resume;
  const wait=new Promise(resolve=>resume=resolve);
  await page.route(u=>u.pathname==='/api/projects',async route=>{await wait;await route.continue().catch(()=>{});});
  try {
    await expect(button(page,'共享 V1')).not.toBeVisible({timeout:8500});
    await expect(page.getByText('个人手册.md',{exact:true})).toBeVisible();
    await expect(button(page,'上传资料')).toBeVisible();
    await expect(page.locator('body')).not.toContainText('暂不可确认的项目');
    await expect(page.getByText(/暂时无法核对项目权限/)).toBeVisible();
    await page.screenshot({path:info.outputPath('personal-isolation.png')});
    if(!await button(page,'查看 V1 原文').isVisible()) await button(page,'版本记录').click();
    await button(page,'查看 V1 原文').click();
    await expect(page.getByRole('dialog')).toContainText('个人原文未受影响');
  } finally {resume();}
});

test('同账号重新登录后个人资料页拒绝迟到原文',async({page})=>{
  const {account}=await register(page.request);
  const manual=await upload(page.request,null,'个人指南.md','旧会话原文');
  await page.goto('/workbench/?view=library');
  await button(page,'版本记录').click();
  let ready;
  const pending=new Promise(resolve=>ready=resolve);
  await page.route('**/manuals/'+manual+'/versions/1/source',async route=>{
    const response=await route.fetch();
    ready({route,response});
  },{times:1});
  await button(page,'查看 V1 原文').click();
  const {route,response}=await pending;
  expect(response.status()).toBe(200);
  await page.evaluate(()=>{
    window.exposed=false;
    new MutationObserver(records=>{
      for(const r of records) for(const n of r.addedNodes)
        if(n.textContent.includes('旧会话原文')) window.exposed=true;
    }).observe(document.body,{subtree:true,childList:true});
  });
  await post(page.request,'/api/account-session',{account,password:'synthetic-only'});
  await route.fulfill({response});
  await expect(page.getByRole('dialog')).not.toBeVisible({timeout:6000});
  expect(await page.evaluate(()=>window.exposed)).toBe(false);
});
