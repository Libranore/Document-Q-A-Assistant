import { bindingHeaders, grantToken } from './gitlab-confirmation.mjs';
import {test,expect} from '@playwright/test';
import {randomUUID} from 'node:crypto';

async function post(api,url,data={}) {
  const headers=url.includes('/gitlab/') ? await bindingHeaders(api) : {};
  const r=await api.post(url,{data,headers});
  expect(r.status()).toBe(200);
  return r.json();
}
async function project(api) {
  const user={account:'oauth-'+randomUUID(),password:'assistant-test'};
  await post(api,'/api/accounts',user);
  const {id}=await post(api,'/api/projects',{name:'只读授权'});
  const root='/api/projects/'+id;
  await post(api,root+'/repository',{repository:'team/pay'});
  return {id,root,user};
}
test('从项目只读授权，回到原项目按本人身份查看仓库资料',async({page})=>{
  const api=page.request,{id,root}=await project(api);
  await page.goto('/projects.html?project='+id);
  await page.getByRole('button',{name:'连接 GitLab',exact:true}).click({timeout:5000});
  await expect(page).toHaveURL(/^http:\/\/127.0.0.1:18173\/oauth\/authorize\?/);
  expect(new URL(page.url()).searchParams.get('scope')).toBe('read_api');
  await page.getByRole('link',{name:'同意授权'}).click();
  await expect(page).toHaveURL('/projects.html?project='+id);
  await expect(page.locator('#repository')).toContainText('@reader101');
  const state=await (await api.get(root+'/connection')).json();
  expect(state).toMatchObject({connected:true,gitlab:{id:101,username:'reader101'}});
  const search=await (await api.get(root+'/search?q=重试')).json();
  expect(search.hits.some(h=>h.path==='Spec.md')).toBeTruthy();
  expect(JSON.stringify([state,search])).not.toMatch(/oauth-secret|refresh-secret|test-client-secret/);
  await page.goto('/projects.html');
  await page.getByRole('link',{name:'个人中心'}).click();
  await expect(page.getByRole('status')).toContainText('@reader101');
});

test('个人中心授权可在两个项目读取，接受邀请前后和被移除后按本人资格隔离',async({page,request})=>{
  const api=page.request, mine=await project(api), other=await project(request);
  await receive(request,await callback(request,other.root,501));
  await post(request,other.root+'/members',{account:mine.user.account});
  const search=async root=>(await (await api.get(root+'/search?q=重试')).json()).hits.map(h=>h.path);
  await page.goto('/projects.html?project='+other.id);
  await expect(page.getByRole('alert')).toContainText('无权查看');
  expect((await api.get(other.root+'/connection')).status()).toBe(404);
  await post(api,other.root+'/accept');
  expect((await api.post(other.root+'/members',{data:{account:'someone'}})).status()).toBe(403);
  await post(api,other.root+'/documents',{filename:'本地.md',text:'重试次数'});
  expect(await search(other.root)).toEqual(['本地.md']);
  await page.goto('/projects.html');
  await page.getByRole('link',{name:'个人中心'}).click({timeout:4000});
  await page.getByRole('button',{name:'连接 GitLab'}).click();
  await page.waitForURL(/\/oauth\/authorize\?/);
  await page.goto(page.url()+'&test_user=502');
  await page.getByRole('link',{name:'同意授权'}).click();
  await expect(page.getByRole('status')).toContainText('@reader502');
  for(const {root,id} of [mine,other]) {
    expect(await search(root)).toContain('Spec.md');
    await page.goto('/projects.html?project='+id);
    await expect(page.locator('#repository')).toContainText('@reader502');
  }
  expect((await request.delete(other.root+'/members/'+mine.user.account)).ok()).toBeTruthy();
  await page.reload();
  await expect(page.getByRole('alert')).toContainText('无权查看');
  expect((await api.post(other.root+'/sync',{data:{}})).status()).toBe(404);
  expect(await search(mine.root)).toContain('Spec.md');
  expect(await state(request,other.root)).toMatchObject({id:501});
  await post(request,other.root+'/members',{account:mine.user.account});
  await post(api,other.root+'/accept');
  const first=await post(api,other.root+'/questions',{question:'支付失败后重试几次？'});
  expect(first.run.status).toBe('complete');
  expect(first.citations.some(c=>c.path==='Spec.md')).toBeTruthy();
  expect(await search(other.root)).toContain('Spec.md');
});

async function callback(api,root,id) {
  const {url}=await post(api,root+'/gitlab/authorize');
  const html=await (await api.get(url+'&test_user='+id)).text();
  return new URL(html.match(/href="([^"]+)"/)[1]);
}
const receive=(api,url)=>api.get(url.href,{maxRedirects:0});
test('网页双向切换同一身份的授权方式，刷新可见且失效不回退',async({page})=>{
  const api=page.request,{root,id}=await project(api);
  await receive(api,await callback(api,root,603));
  const stale=await callback(api,root,603);
  await page.goto('/projects.html?project='+id);
  const status=page.locator('#oauthState');
  await expect(status).toContainText('OAuth');
  await page.getByText('高级选项',{exact:false}).click();
  const input=page.getByLabel('个人只读令牌');
  await input.fill('pat-603');
  await page.getByRole('button',{name:'使用个人令牌'}).click();
  await expect(status).toContainText('个人令牌');
  await expect(input).toHaveValue('');
  expect((await receive(api,stale)).status()).toBe(400);
  await page.reload();
  await expect(status).toContainText('个人令牌');
  expect(await page.content()).not.toContain('pat-603');
  const revoke=token=>api.post('http://127.0.0.1:18173/deny',{params:{token}});
  await revoke('pat-603');
  expect(await post(api,root+'/sync')).toMatchObject({connected:false,method:'TOKEN'});
  await api.delete('http://127.0.0.1:18173/deny?token=pat-603');
  expect(await post(api,root+'/sync')).toMatchObject({connected:false,method:'TOKEN'});
  await page.getByRole('button',{name:'改用 OAuth'}).click();
  await page.waitForURL(/\/oauth\/authorize\?/);
  await page.goto(page.url()+'&test_user=603');
  await page.getByRole('link',{name:'同意授权'}).click();
  await expect(status).toContainText('OAuth');
  await expect(page.locator('#connectionState')).toContainText('已连接');
  await page.getByRole('link',{name:'个人中心'}).click();
  await expect(status).toContainText('OAuth');
  await post(api,'/api/gitlab/token',{token:'pat-603-alt'});
  await receive(api,await callback(api,root,603));
  await revoke('oauth-secret-603');
  expect(await post(api,root+'/sync')).toMatchObject({connected:false,method:'OAUTH'});
  expect((await (await api.get(root+'/search?q=重试')).json()).hits).toEqual([]);
});
const state=async(api,root)=>(await (await api.get(root+'/connection')).json()).gitlab;
test('旧连接和个人授权并发使用同一 GitLab 身份时只能归属一个成员',async({request,page})=>{
  const other=page.request,first=await project(request),second=await project(other);
  await post(request,first.root+'/connection',{token:'pat-613'});
  expect((await other.post(second.root+'/connection',{data:{token:'pat-613-alt'}})).status()).toBe(409);
  expect((await grantToken(other,'pat-613-alt')).status()).toBe(409);
  expect((await request.delete(first.root+'/connection')).ok()).toBe(true);
  const headers=await bindingHeaders(other);
  const results=await Promise.all([
    request.post(first.root+'/connection',{data:{token:'pat-613'}}),
    other.post('/api/gitlab/token',{headers,data:{token:'pat-613-alt'}})
  ]);
  expect(results.map(r=>r.status()).sort()).toEqual([200,409]);
});
test('手动授权须核实只读权限和本人身份，拒绝时保留当前绑定和连接',async({page,request})=>{
  const {root}=await project(request),other=await project(page.request);
  const submit=token=>grantToken(request,token,root+'/gitlab/token');
  const result=await submit('pat-601');
  expect(result.status()).toBe(200);
  expect(await result.json()).toMatchObject({gitlab:{id:601,username:'reader601'},method:'TOKEN'});
  expect((await grantToken(page.request,'pat-601',other.root+'/gitlab/token')).status()).toBe(409);
  for(const token of ['pat-601','pat-612-unknown','pat-612-write','invalid']) {
    const rejected=await page.request.post(other.root+'/connection',{data:{token}});
    expect(rejected.status()).toBe(token==='pat-601'?409:403);
  }
  expect(await state(page.request,other.root)).toBeNull();
  for(const token of ['bad-pat','pat-601-write','pat-601-unknown','pat-601-mismatch','pat-601-fraction','pat-602']) {
    const response=await submit(token);
    expect([400,403,409]).toContain(response.status());
    expect(await response.text()).not.toContain(token);
  }
  const current=await post(request,root+'/sync'),search=await (await request.get(root+'/search?q=重试')).json();
  expect(current).toMatchObject({connected:true,method:'TOKEN',repositoryId:21,gitlab:{id:601}});
  expect(search.hits.some(h=>h.path==='Spec.md')).toBeTruthy();
  expect(JSON.stringify([current,search])).not.toContain('pat-601');
  const next='/api/projects/'+(await post(request,'/api/projects',{name:'新关联'})).id;
  await post(request,next+'/repository',{repository:'team/collab'});
  const nextState=await (await request.get(next+'/connection')).json();
  expect(nextState).toMatchObject({connected:true,method:'TOKEN',repositoryId:12,gitlab:{id:601}});
  expect((await (await request.get(next+'/search?q=银杏')).json()).hits.length).toBeGreaterThan(0);
});
test('同一 GitLab 身份并发绑定只有一方成功，换号和重复回调不能覆盖',async({page,request})=>{
  const clients=[page.request,request];
  const roots=await Promise.all(clients.map(async api=>(await project(api)).root));
  const callbacks=await Promise.all(clients.map((api,i)=>callback(api,roots[i],202)));
  await Promise.all(clients.map((api,i)=>receive(api,callbacks[i])));
  const identities=await Promise.all(clients.map((api,i)=>state(api,roots[i])));
  expect(identities.filter(Boolean)).toEqual([{id:202,username:'reader202'}]);
  const i=identities.findIndex(Boolean),api=clients[i],root=roots[i];
  expect((await receive(api,callbacks[i])).status()).toBe(400);
  const changed=await receive(api,await callback(api,root,203));
  expect(changed.headers().location).toContain('oauth=conflict');
  expect(await state(api,root)).toEqual(identities[i]);
  expect((await api.post(root+'/connection',{data:{token:'another'}})).status()).toBe(409);
});
test('取消、拒绝、旧操作、错误会话及移除成员后的回调均不能绑定',async({page,request})=>{
  const {user,root}=await project(request);
  const other=page.request;
  await post(other,'/api/account-session',user);
  const old=await callback(request,root,301);
  const denied=await callback(request,root,302);
  expect((await receive(request,old)).status()).toBe(400);
  expect((await receive(other,denied)).status()).toBe(400);
  const cancel=new URL(denied);
  cancel.searchParams.delete('code');
  cancel.searchParams.set('error','access_denied');
  expect((await receive(request,cancel)).headers().location).toContain('oauth=cancelled');
  expect((await receive(request,denied)).status()).toBe(400);
  expect(await state(request,root)).toBeNull();
  const expired=await receive(request,await callback(request,root,304));
  expect(expired.headers().location).toContain('oauth=failed');
  expect(await state(request,root)).toBeNull();
  const guest=await project(other);
  await post(request,root+'/members',{account:guest.user.account});
  await post(other,root+'/accept');
  const removed=await callback(other,root,303);
  await request.delete(root+'/members/'+guest.user.account);
  expect((await receive(other,removed)).status()).toBe(404);
  expect(await state(other,guest.root)).toBeNull();
});
test('无权读取原仓库的 OAuth 身份不能覆盖项目旧连接',async({request})=>{
  const {root}=await project(request);
  await post(request,root+'/connection',{token:randomUUID()});
  const response=await receive(request,await callback(request,root,401));
  expect(response.headers().location).toContain('oauth=failed');
  expect(await post(request,root+'/sync')).toMatchObject({connected:true,repositoryId:21,gitlab:null});
  await post(request,'/api/gitlab/token',{token:'pat-604'});
  expect((await request.delete(root+'/connection')).ok()).toBeTruthy();
  expect(await post(request,root+'/sync')).toMatchObject({connected:false,paused:true,gitlab:{id:604}});
  await post(request,root+'/gitlab/token',{token:'pat-604'});
  expect(await post(request,root+'/sync')).toMatchObject({connected:true,paused:false,gitlab:{id:604}});
});

const gitlab='http://127.0.0.1:18173';
const get=async(api,url)=>(await api.get(url)).json();
test('逐项目迁移旧令牌，取消和冲突保留原连接，迁移后不再补读',async({page})=>{
  const api=page.request,{id,root}=await project(api);
  const other=(await post(api,'/api/projects',{name:'旧项目二'})).id,second='/api/projects/'+other;
  await post(api,second+'/repository',{repository:'team/pay'});
  for(const project of [root,second]) {
    expect(await post(api,project+'/connection',{token:randomUUID()})).toMatchObject({connected:true,gitlab:null,legacyConnection:true});
  }
  const original=await post(api,root+'/questions',{question:'支付失败后重试几次？'});
  const href=original.citations.find(c=>c.path==='Spec.md').href, evidence=await get(api,href);
  const fresh='/api/projects/'+(await post(api,'/api/projects',{name:'新加入'})).id;
  await post(api,fresh+'/repository',{repository:'team/pay'});
  expect(await post(api,fresh+'/sync')).toMatchObject({connected:false,gitlab:null});
  await page.goto('/projects.html?project='+id);
  const migrate=page.getByRole('button',{name:'迁移到 OAuth'});
  await migrate.click({timeout:4000});
  await page.waitForURL(/oauth\/authorize/);
  const cancel=new URL(await page.getByRole('link',{name:'同意授权'}).getAttribute('href'));
  cancel.searchParams.delete('code');
  cancel.searchParams.set('error','access_denied');
  await page.goto(cancel.href);
  await expect(page.locator('#oauthState')).toContainText('已取消授权');
  expect(await post(api,root+'/sync')).toMatchObject({connected:true,legacyConnection:true});
  await migrate.click();
  await page.waitForURL(/oauth\/authorize/);
  await page.goto(page.url()+'&test_user=705');
  await page.getByRole('link',{name:'同意授权'}).click();
  await expect(page.locator('#oauthState')).toContainText('@reader705');
  expect(await get(api,href)).toEqual(evidence);
  expect(await post(api,second+'/sync')).toMatchObject({connected:true,legacyConnection:true});
  await page.goto('/projects.html?project='+other);
  await page.locator('#advanced summary').click();
  const submit=async token=>{
    await page.getByLabel('个人只读令牌').fill(token);
    await page.getByRole('button',{name:'迁移到个人令牌'}).click();
  };
  await submit('pat-706');
  await expect(page.getByRole('alert')).toContainText('绑定冲突');
  expect(await post(api,second+'/sync')).toMatchObject({connected:true,legacyConnection:true});
  await submit('pat-705');
  await expect(page.locator('#oauthState')).toContainText('已绑定 @reader705 · 个人令牌');
  await api.post(gitlab+'/deny?token=pat-705');
  for(const project of [root,second]) {
    expect(await post(api,project+'/sync')).toMatchObject({connected:false,legacyConnection:false});
    expect((await get(api,project+'/search?q=重试')).hits).toEqual([]);
  }
  expect((await api.get(href)).status()).toBe(404);
});

test('退出后自动续期同步，续期失败保留身份并在两个入口提示重新授权',async({page,request})=>{
  const {root:userRoot,user}=await project(request),api=page.request,{id,root}=await project(api);
  await receive(request,await callback(request,userRoot,706));
  await receive(api,await callback(api,root,707));
  const before=await get(request,userRoot+'/connection');
  await request.delete('/api/account-session');
  await request.post(gitlab+'/add-note?token=oauth-secret-706-renewed');
  await expect.poll(async()=>(await get(api,'/api/gitlab')).expired,{timeout:16000}).toBe(true);
  // Allow a complete scheduled pass after the three-second grant has expired.
  await new Promise(resolve=>setTimeout(resolve,4000));
  // Hold later reconciliation passes so that logging in cannot advance the timestamp.
  const gate=gitlab+'/hold-task-tool?token=oauth-secret-706-renewed';
  await request.put(gate);
  try {
    await post(request,'/api/account-session',user);
    const after=await get(request,userRoot+'/connection');
    expect(Date.parse(after.lastSuccess)).toBeGreaterThan(Date.parse(before.lastSuccess));
  } finally {await request.delete(gate);}
  const updated=await post(request,userRoot+'/questions',{question:'支付失败后重试几次？'});
  const doc=await get(request,updated.citations.at(-1).href+'?expand=true');
  expect(doc.history.some(d=>d.reviews.some(r=>r.note==='35'))).toBe(true);
  for(const query of ['?account','?project='+id]) {
    await page.goto('/projects.html'+query);
    await expect(page.locator('#oauthState')).toContainText('授权已失效，请重新授权');
    await expect(page.locator('#oauthState')).toContainText('@reader707');
  }
  expect((await grantToken(api,'pat-708')).status()).toBe(409);
  expect(await post(api,root+'/sync')).toMatchObject({connected:false,expired:true});
  await post(api,'/api/gitlab/token',{token:'pat-707'});
  expect(await get(api,root+'/connection')).toMatchObject({connected:true,expired:false,gitlab:{id:707}});
});

test('跨会话解绑使旧操作、在途读取和书签失效，换号后按当前权限恢复',async({page,request})=>{
  const api=page.request,{root,id,user}=await project(api);
  await post(api,'/api/gitlab/token',{token:'pat-710'});
  await post(request,'/api/account-session',user);
  const pending=await callback(request,root,710);
  const chat=await post(api,root+'/questions',{question:'支付失败后重试几次？'});
  const href=chat.citations.find(c=>c.path==='Spec.md').href,original=await get(api,href);
  await post(api,root+'/documents',{filename:'本地.md',text:'重试次数'});
  await page.goto('/projects.html?project='+id);
  await expect(page.getByRole('button',{name:'解绑 GitLab'})).toBeVisible();
  await request.post(gitlab+'/delay-next-file?token=pat-710');
  const reading=request.get(href);
  await expect.poll(async()=>(await get(request,gitlab+'/file-state?token=pat-710')).reading).toBeTruthy();
  page.on('dialog',dialog=>dialog.accept());
  await page.getByRole('button',{name:'解绑 GitLab'}).click();
  await expect(page.locator('#oauthState')).toContainText('尚未绑定');
  expect((await reading).ok()).toBeFalsy();
  await receive(request,pending);
  expect(await get(request,'/api/gitlab')).toMatchObject({gitlab:null});
  expect(await post(api,root+'/sync')).toMatchObject({connected:false,associated:true,repository:null});
  expect((await get(api,root+'/conversations/'+chat.id)).citations).toEqual([]);
  expect((await get(api,root+'/search?q=重试')).hits.map(h=>h.path)).toEqual(['本地.md']);
  await receive(api,await callback(api,root,401));
  expect(await state(api,root)).toMatchObject({id:401});
  expect((await api.get(href)).status()).toBe(404);
  await page.goto('/projects.html?account');
  await page.getByRole('button',{name:'解绑 GitLab'}).click();
  await expect(page.locator('#oauthState')).toContainText('尚未绑定');
  await post(api,'/api/gitlab/token',{token:'pat-711'});
  await post(api,'/api/account-session',user);
  expect(await get(api,href)).toEqual(original);
});

test('创建者从可读候选多选，成员仅见本人可读的关联，旧来源和关联不重复',async({page,request})=>{
  const api=page.request,{root,id}=await project(api),guest=await project(request);
  await post(api,root+'/gitlab/token',{token:'pat-801'});
  const before=await get(api,root+'/search?q=重试'),href=before.hits[0].href;
  await post(api,root+'/members',{account:guest.user.account});
  await post(request,root+'/accept');
  await page.goto('/projects.html?project='+id);
  await page.getByRole('button',{name:'选择仓库'}).click({timeout:4000});
  await page.getByLabel('team/frontend').check();
  await page.getByLabel('team/docs').check();
  await expect(page.locator('#link')).not.toContainText('team/hidden');
  await page.getByRole('button',{name:'关联所选仓库'}).click();
  await expect(page.locator('#sources a')).toHaveCount(3);
  await page.reload();
  await expect(page.locator('#sources a')).toHaveCount(3);
  await expect(page.locator('#sources').getByText('team/frontend')).toHaveAttribute('href',gitlab+'/team/frontend');
  const list=()=>get(api,root+'/repositories');
  await post(api,root+'/repositories',{repositoryIds:[21,31,31]});
  expect((await list()).repositories.map(r=>r.id).sort()).toEqual([21,31,32]);
  expect((await api.get(href)).ok()).toBe(true);
  expect((await api.post(root+'/repositories',{data:{repositoryIds:[12,33]}})).status()).toBe(403);
  expect((await list()).repositories).toHaveLength(3);
  expect(await get(request,root+'/repositories')).toEqual({repositories:[],partial:true});
  await post(request,'/api/gitlab/token',{token:'pat-802'});
  expect((await request.post(root+'/repositories',{data:{repositoryIds:[31]}})).status()).toBe(403);
  for(const route of ['/repositories','/repository-candidates']) {
    const view=await get(request,root+route);
    expect(view.repositories.map(r=>r.path)).toEqual(['team/frontend']);
    expect(JSON.stringify(view)).not.toMatch(/team\/(pay|docs)/);
  }
  expect(await get(request,root+'/connection')).toMatchObject({repository:null,connected:false,expired:false});
  const fresh='/api/projects/'+(await post(request,'/api/projects',{name:'隔离项目'})).id;
  expect((await request.post(fresh+'/repository',{data:{repository:'team/docs'}})).status()).toBe(403);
  expect(await get(request,fresh+'/repositories')).toEqual({repositories:[],partial:false});
  await post(request,fresh+'/repositories',{repositoryIds:[31]});
  expect((await get(request,fresh+'/repositories')).repositories.map(r=>r.id)).toEqual([31]);
  await post(api,'/api/account-session',guest.user);
  await page.reload();
  await expect(page.locator('#sources')).toContainText('team/frontend');
  await expect(page.locator('#repository')).toContainText('部分资料不可用');
  await expect(page.locator('#project')).not.toContainText(/team\/(pay|docs)/);
  await expect(page.getByRole('button',{name:'选择仓库'})).toBeHidden();
});

test('旧项目保留原令牌并用个人授权打开新增仓库，代码权限收回后隐藏路径',async({request})=>{
  const {root}=await project(request);
  const legacy=randomUUID();
  await post(request,root+'/connection',{token:legacy});
  await post(request,'/api/gitlab/token',{token:'pat-8020'});
  await post(request,root+'/repositories',{repositoryIds:[31]});
  const sources=()=>get(request,root+'/repositories');
  expect((await sources()).repositories.map(r=>r.id)).toEqual([21,31]);
  await request.post(gitlab+'/hide-tree?token='+legacy);
  expect(await get(request,root+'/connection')).toMatchObject({legacyConnection:true,repository:null,connected:false});
  const partial=await sources();
  expect(partial.partial).toBe(true);
  expect(partial.repositories.map(r=>r.id)).toEqual([31]);
  expect(JSON.stringify(partial)).not.toContain('team/pay');
  expect((await get(request,root+'/search?q=重试')).hits).toEqual([]);
});

test('同步读取中途到期的 OAuth 授权仍能续期',async({request})=>{
  const {root}=await project(request);
  await receive(request,await callback(request,root,709));
  expect(await post(request,root+'/sync')).toMatchObject({connected:true,expired:false,gitlab:{id:709}});
});

test('首次读取发现撤权仍能检索本地文档，不返回缓存的仓库内容',async({request})=>{
  const {root}=await project(request);
  await post(request,root+'/documents',{filename:'值班.md',text:'支付重试次数'});
  await post(request,root+'/gitlab/token',{token:'pat-712'});
  const search=async()=>{
    const result=await request.get(root+'/search?q=重试');
    expect(result.status()).toBe(200);
    return (await result.json()).hits.map(hit=>hit.path);
  };
  expect(await search()).toContain('Spec.md');
  await request.post(gitlab+'/deny?token=pat-712');
  expect(await search()).toEqual(['值班.md']);
  expect(await get(request,'/api/gitlab')).toMatchObject({expired:true,gitlab:{id:712}});
});

test('明确迁移后按新身份权限隐藏原仓库，未关联仓库的项目也能提示失效',async({request})=>{
  const {root}=await project(request);
  await post(request,root+'/connection',{token:randomUUID()});
  const hit=(await get(request,root+'/search?q=重试')).hits[0];
  const empty='/api/projects/'+(await post(request,'/api/projects',{name:'独立项目'})).id;
  await post(request,root+'/gitlab/token?migrate=true',{token:'pat-803'});
  expect(await get(request,root+'/connection')).toMatchObject({legacyConnection:false,connected:false,expired:false,repository:null});
  expect((await request.get(hit.href)).status()).toBe(404);
  await request.post(gitlab+'/deny?token=pat-803');
  expect(await get(request,empty+'/connection')).toMatchObject({expired:true,gitlab:{id:803}});
});
