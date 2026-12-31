import { bindingHeaders, grantToken, unbind as unbindCurrent } from './gitlab-confirmation.mjs';
import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';

async function register(api) {
  const response = await api.post('/api/accounts', { data: { account: 'wb-' + randomUUID(), password: 'wb-test-pass' } });
  expect(response.ok()).toBeTruthy();
  return response.json();
}

test('个人授权只允许回到已加入空间，取消不接受回调指定的地址', async ({ request }) => {
  await register(request);
  const project = await (await request.post('/api/projects', { data: { name: '工作台项目' } })).json();
  const headers = await bindingHeaders(request);
  const authorize = returnTo => request.post('/api/gitlab/authorize', { params: { returnTo }, data: {}, headers });
  for (const path of ['https://other.invalid/', '//other.invalid', '/workbench/../', '/workbench/?next=other']) {
    expect((await authorize(path)).status()).toBe(400);
  }
  expect((await authorize('/workbench/p/' + randomUUID())).status()).toBe(404);
  for (const path of ['/workbench/', '/workbench/p/' + project.id]) {
    const response = await authorize(path);
    expect(response.status()).toBe(200);
    const state = new URL((await response.json()).url).searchParams.get('state');
    const cancel = await request.get('/api/gitlab/callback', {
      params: { state, error: 'access_denied', returnTo: 'https://other.invalid/' }, maxRedirects: 0,
    });
    expect(cancel.status()).toBe(303);
    expect(cancel.headers().location).toBe(path + '?oauth=cancelled');
    expect((await request.get('/api/gitlab/callback', { params: { state } })).status()).toBe(400);
  }
});

test('旧设置页不能解绑或覆盖另一个会话刚核实的个人授权', async ({ request, page }) => {
  const user = { account: 'wb-' + randomUUID(), password: 'wb-test-pass' };
  const { generation } = await (await request.post('/api/accounts', { data: user })).json();
  const second = page.request;
  await second.post('/api/account-session', { data: user });
  const identity = await request.get('/api/gitlab');
  expect(identity.headers()['cache-control']).toContain('no-store');
  const revision = identity.headers()['x-gitlab-revision'];
  expect(revision).toBeTruthy();
  const headers = { 'X-GitLab-Revision': revision, 'X-Session-Generation': generation };
  const data = { token: 'pat-8201' };
  const foreign = { ...headers, Origin: 'https://other.invalid' };
  expect((await request.post('/api/gitlab/authorize', { data: {}, headers: foreign })).status()).toBe(403);
  expect((await request.post('/api/gitlab/token', { data, headers: foreign })).status()).toBe(403);
  expect((await request.delete('/api/gitlab', { headers: foreign })).status()).toBe(403);
  expect((await grantToken(second, data.token)).ok()).toBeTruthy();
  expect((await request.delete('/api/gitlab', { headers })).status()).toBe(409);
  expect((await request.post('/api/gitlab/token', { headers, data })).status()).toBe(409);
  expect((await request.post('/api/gitlab/authorize', { headers, data: {} })).status()).toBe(409);
  expect(await (await request.get('/api/gitlab')).json()).toMatchObject({ gitlab: { id: 8201 }, method: 'TOKEN' });
});

const action = (page, name) => page.getByRole('button', { name, exact: true });
async function authorize(page, id) {
  await action(page, '账号设置').click();
  await action(page, '连接 GitLab').click();
  await page.waitForURL(/\/oauth\/authorize\?/);
  const url = new URL(page.url());
  expect(url.searchParams.get('scope')).toBe('read_api');
  url.searchParams.set('test_user', id);
  await page.goto(url.href);
  await page.getByRole('link', { name: '同意授权' }).click();
}

test('工作台从项目回跳，换授权方式、解绑并清理其他标签的身份', async ({ page, context }, info) => {
  await register(page.request);
  const project = await (await page.request.post('/api/projects', { data: { name: '合成项目' } })).json();
  const path = '/workbench/p/' + project.id;
  await page.goto(path);
  await expect(action(page, '账号设置')).toBeVisible();
  await authorize(page, 8202);
  const modal = page.getByRole('dialog');
  await expect(modal).toContainText('@reader8202 · OAuth');
  await expect(page).toHaveURL(path);
  await modal.getByText('高级选项').click();
  await modal.getByLabel('个人只读令牌').fill('pat-8202');
  await action(modal, '使用个人令牌').click();
  await expect(modal).toContainText('@reader8202 · 个人令牌');
  expect(await page.content()).not.toContain('pat-8202');
  await page.screenshot({ path: info.outputPath('gitlab-settings.png') });

  const second = await context.newPage();
  await second.goto('/workbench/');
  await action(second, '账号设置').click();
  await action(second, '解绑账号').click();
  await action(second, '确认解绑').click();
  await expect(second.getByRole('dialog')).toContainText('尚未绑定');
  await expect(page.locator('body')).not.toContainText('@reader8202');
  await page.reload();
  await action(page, '账号设置').click();
  await expect(modal).toContainText('尚未绑定');
});

for(const [i,entry] of ['个人中心','项目页','工作台'].entries()) test(entry+' 换绑后旧确认不得解绑新身份',async({page,request})=>{
  const user={account:'switch-'+randomUUID(),password:'synthetic-password'};
  await request.post('/api/accounts',{data:user});
  await page.request.post('/api/account-session',{data:user});
  const bind=n=>grantToken(request,'pat-'+n);
  const prev=8260+i*2;
  expect((await bind(prev)).ok()).toBe(true);
  const {id}=await (await request.post('/api/projects',{data:{name:'换绑'}})).json();
  page.on('dialog',dialog=>dialog.accept());
  await page.goto(['/projects.html?account','/projects.html?project='+id,'/workbench/'][i]);
  if(i===2) await action(page,'账号设置').click();
  const panel=i===2?page.getByRole('dialog'):page.locator('#oauthState');
  await expect(panel).toContainText('@reader'+prev);
  if(i===2) await action(page,'解绑账号').click();
  expect((await unbindCurrent(request)).ok()).toBe(true);
  expect((await bind(prev+1)).ok()).toBe(true);
  const unbind=()=>i===2?action(page,'确认解绑').click():page.locator('#unbind').click();
  const stale=page.waitForResponse(r=>r.url().endsWith('/gitlab') && r.request().method()==='DELETE');
  await unbind();
  expect((await stale).status()).toBe(409);
  await expect(panel).not.toContainText('@reader'+prev);
  await expect(panel).toContainText('@reader'+(prev+1));
  expect((await (await request.get('/api/gitlab')).json()).gitlab.id).toBe(prev+1);
  if(i===2) await action(page,'解绑账号').click();
  await unbind();
  await expect(panel).toContainText('尚未绑定');
});

for(const [title,entry,prev,mode] of [
  ['旧项目页换绑冲突后清空旧原文和检索结果，保留新身份及可读来源','旧项目页',9921],
  ['个人中心换绑冲突后清空其他标签的旧原文和检索结果','个人中心',9923],
  ['工作台换绑冲突后清空其他标签的旧原文和检索结果','工作台',9925],
  ['其他设备换绑后无操作的旧项目页也要清空旧原文和迟到结果','旧项目页',9927,'idle'],
  ['个人中心 OAuth 回跳冲突后清空其他标签的旧原文','个人中心',9929,'oauth'],
  ['工作台 OAuth 回跳冲突后清空其他标签的旧原文','工作台',9931,'oauth'],
]) test(title,async({page,request})=>{
  const next=prev+1;
  const user={account:'preview-'+randomUUID(),password:'synthetic-password'};
  expect((await request.post('/api/accounts',{data:user})).ok()).toBe(true);
  expect((await page.request.post('/api/account-session',{data:user})).ok()).toBe(true);
  const bind=n=>grantToken(request,'pat-'+n);
  expect((await bind(prev)).ok()).toBe(true);
  const {id}=await (await request.post('/api/projects',{data:{name:'预览换绑'}})).json();
  const root='/api/projects/'+id;
  expect((await request.post(root+'/repositories',{data:{repositoryIds:[31,21]}})).ok()).toBe(true);
  const sync=async()=>expect((await request.post(root+'/sync',{data:{}})).ok()).toBe(true);
  await sync();
  page.on('dialog',dialog=>dialog.accept());
  await page.goto('/projects.html?project='+id);
  const panel=page.locator('#oauthState'), matches=page.locator('#matches'), preview=page.locator('#preview');
  await expect(panel).toContainText('@reader'+prev);
  const search=async()=>{
    await page.locator('#search input[name=q]').fill('重试');
    await page.locator('#search button').click();
    await expect(matches).toContainText('team/frontend');
  };
  await search();
  await matches.getByRole('button',{name:/team\/pay/}).first().click();
  await expect(preview).toContainText('team/pay');
  const tab=await page.context().newPage();
  await tab.goto(page.url());
  await expect(tab.locator('#oauthState')).toContainText('@reader'+prev);
  await tab.locator('#search input[name=q]').fill('重试');
  await tab.locator('#search button').click();
  const hit=tab.locator('#matches').getByRole('button',{name:/team\/pay/}).first();
  await expect(hit).toBeVisible();
  const settings=entry==='旧项目页'?page:await page.context().newPage();
  if(entry==='个人中心') {
    settings.on('dialog',dialog=>dialog.accept());
    await settings.goto('/projects.html?account');
  }
  if(entry==='工作台') {
    await settings.goto('/workbench/');
    await action(settings,'账号设置').click();
    if(!mode) await action(settings,'解绑账号').click();
  }
  const identity=entry==='工作台'?settings.getByRole('dialog'):settings.locator('#oauthState');
  await expect(identity).toContainText('@reader'+prev);
  if(mode==='oauth') {
    if(entry==='工作台') await action(settings,'改用 OAuth').click();
    else await settings.locator('#authorize').click();
    await settings.waitForURL(/[/]oauth[/]authorize[?]/);
    const auth=new URL(settings.url());
    auth.searchParams.set('test_user',prev);
    await settings.goto(auth.href);
  }
  const {hits}=await (await request.get(root+'/search?q=重试&source=21')).json();
  const url=new URL(hits[0].href,page.url());
  let release, ready;
  const held=new Promise(resolve=>{release=resolve});
  const loaded=new Promise(resolve=>{ready=resolve});
  await tab.route(u=>u.pathname===url.pathname,async route=>{
    const response=await route.fetch();
    ready(response.status());
    await held;
    await route.fulfill({response});
  },{times:1});
  await hit.click();
  expect(await loaded).toBe(200);
  expect((await unbindCurrent(request)).ok()).toBe(true);
  const revoke='http://127.0.0.1:18173/source-state?user='+next+'&repo=21&mode=revoke';
  expect((await request.post(revoke)).ok()).toBe(true);
  try {
    expect((await bind(next)).ok()).toBe(true);
    await sync();
    if(mode==='oauth') {
      await settings.getByRole('link',{name:'同意授权'}).click();
      await expect(identity).toContainText(/冲突|其他绑定/);
    } else if(!mode) {
      const stale=settings.waitForResponse(r=>r.url().endsWith('/gitlab') && r.request().method()==='DELETE');
      if(entry==='工作台') await action(settings,'确认解绑').click();
      else await settings.locator('#unbind').click();
      expect((await stale).status()).toBe(409);
    }
    await expect(identity).toContainText('@reader'+next);
    await expect(panel).toContainText('@reader'+next);
    expect((await (await request.get('/api/gitlab')).json()).gitlab.id).toBe(next);
    await expect(preview).toBeEmpty();
    await expect(matches).toBeEmpty();
    await expect(tab.locator('#oauthState')).toContainText('@reader'+next);
    release();
    await expect(tab.locator('#preview')).toBeEmpty();
    await expect(tab.locator('#matches')).toBeEmpty();
    await search();
    await expect(matches).not.toContainText('team/pay');
    await matches.getByRole('button',{name:/team\/frontend/}).first().click();
    await expect(preview).toContainText('team/frontend');
  } finally {
    release();
    await tab.close();
    if(settings!==page) await settings.close();
    await request.delete(revoke);
  }
});

test('旧页在会话切换后不能解绑同版本的另一账号',async({page})=>{
  const bind=async id=>{
    await register(page.request);
    expect((await grantToken(page.request,'pat-'+id)).ok()).toBe(true);
  };
  await bind(8270);
  await page.goto('/projects.html?account');
  await expect(page.locator('#oauthState')).toContainText('@reader8270');
  await page.request.delete('/api/account-session');
  await bind(8271);
  page.on('dialog',dialog=>dialog.accept());
  const stale=page.waitForResponse(r=>r.url().endsWith('/gitlab') && r.request().method()==='DELETE');
  await page.locator('#unbind').click();
  expect((await stale).status()).toBe(409);
  await expect(page.locator('#oauthState')).toContainText('@reader8271');
  expect((await (await page.request.get('/api/gitlab')).json()).gitlab.id).toBe(8271);
});

test('升级前缺少确认版本或登录代次的授权操作必须刷新，不能解绑或覆盖当前身份',async({request})=>{
  await register(request);
  const {id}=await (await request.post('/api/projects',{data:{name:'升级保留'}})).json();
  expect((await grantToken(request,'pat-8280')).status()).toBe(200);
  const current=await bindingHeaders(request);
  for(const path of ['/api/gitlab','/api/projects/'+id+'/gitlab']) {
    for(const headers of [{},{'X-Session-Generation':current['X-Session-Generation']},
      {'X-GitLab-Revision':current['X-GitLab-Revision']}]) {
      expect((await request.delete(path,{headers})).status()).toBe(409);
      expect((await request.post(path+'/token',{data:{token:'pat-8280'},headers})).status()).toBe(409);
      expect((await request.post(path+'/authorize',{data:{},headers})).status()).toBe(409);
    }
  }
  expect(await bindingHeaders(request)).toEqual(current);
  expect((await (await request.get('/api/gitlab')).json()).gitlab.id).toBe(8280);
  expect((await request.delete('/api/gitlab',{headers:current})).status()).toBe(200);
});

test('项目页无法复核 GitLab 授权时清理旧内容，刷新后可重新核对',async({page})=>{
  await register(page.request);
  expect((await grantToken(page.request,'pat-8281')).status()).toBe(200);
  const {id}=await (await page.request.post('/api/projects',{data:{name:'授权复核'}})).json();
  await page.goto('/projects.html?project='+id);
  await expect(page.locator('#oauthState')).toContainText('@reader8281');
  let release;
  const held=new Promise(resolve=>{release=resolve});
  const route='**/api/gitlab/version';
  await page.route(route,async r=>{await held; await r.abort().catch(()=>{});});
  try {
    await expect(page.getByRole('alert')).toContainText('无法核对 GitLab 授权',{timeout:10000});
    await expect(page.locator('body')).not.toContainText('@reader8281');
  } finally {
    release();
    await page.unroute(route);
  }
  await action(page,'刷新页面').click();
  await expect(page.locator('#oauthState')).toContainText('@reader8281');
});

test('两次轮询之间换绑，迟到的提问响应不能展示旧仓库候选',async({page,request})=>{
  const user={account:'late-'+randomUUID(),password:'synthetic-password'};
  expect((await request.post('/api/accounts',{data:user})).status()).toBe(200);
  expect((await page.request.post('/api/account-session',{data:user})).status()).toBe(200);
  expect((await grantToken(request,'pat-929')).status()).toBe(200);
  const {id}=await (await request.post('/api/projects',{data:{name:'在途提问'}})).json();
  const root='/api/projects/'+id;
  expect((await request.post(root+'/repositories',{data:{repositoryIds:[31,21]}})).status()).toBe(200);
  expect((await request.post(root+'/sync',{data:{}})).status()).toBe(200);
  // Freeze browser timers so only the response itself can trigger a recheck.
  const now=Date.now();
  await page.clock.install({time:now});
  await page.clock.pauseAt(now+1000);
  await page.goto('/projects.html?project='+id);
  await expect(page.locator('#oauthState')).toContainText('@reader929');
  await expect(page.locator('#members')).toContainText(user.account);
  await page.getByLabel('你的问题').fill('!12 正式环境支付失败后最多重试几次？');
  let held;
  const ready=new Promise(resolve=>{held=resolve});
  await page.route(u=>u.pathname===root+'/questions',async route=>{
    const response=await route.fetch();
    held({response,route});
  },{times:1});
  await page.getByText('发送问题').click();
  const {response,route}=await ready;
  expect((await response.json()).candidates.map(c=>c.repository)).toContain('team/pay');
  expect((await unbindCurrent(request)).status()).toBe(200);
  expect((await grantToken(request,'pat-8282')).status()).toBe(200);
  await route.fulfill({response});
  const stale=page.locator('#conversation').getByRole('button',{name:'team/pay'});
  const fresh=page.locator('#oauthState').filter({hasText:'@reader8282'});
  await expect(stale.or(fresh)).toBeVisible();
  await expect(stale).toHaveCount(0);
  await expect(fresh).toBeVisible();
});
