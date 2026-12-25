import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';

const user = () => ({ account:'wb-' + randomUUID(), password:'workbench-test-only' });
async function post(api, path, data) {
  const res = await api.post(path, {data});
  expect(res.status(), await res.text()).toBe(200);
  return res.json();
}

test('同账号重新登录也更换会话代次，迟到请求不能读取项目或退出新会话', async ({request}) => {
  const member = user();
  const first = await post(request, '/api/accounts', member);
  expect(first.generation).toBeTruthy();
  const next = await post(request, '/api/account-session', member);
  expect(next.generation).not.toBe(first.generation);
  const headers = {'X-Session-Generation': first.generation};
  expect((await request.get('/api/projects',{headers})).status()).toBe(409);
  expect((await request.delete('/api/account-session',{headers})).status()).toBe(409);
  const current = await request.get('/api/account-session');
  expect(await current.json()).toEqual(next);
  for (const response of [current, await request.get('/api/projects')]) {
    expect(response.headers()['cache-control']).toContain('no-store');
  }
});

test('多人只为登记的 HTML 深链提供工作台，保留静态文件、API 和原入口状态', async ({request}) => {
  const entry = '/workbench/';
  const home = await request.get(entry);
  expect(home.status()).toBe(200);
  const html = await home.text();
  const deep = entry + 'p/' + randomUUID();
  expect(await (await request.get(deep)).text()).toBe(html);
  expect((await request.get(deep,{headers:{Accept:'application/json'}})).status()).toBe(406);
  const assets = [...html.matchAll(/(?:src|href)="(\/workbench\/assets\/[^"]+)"/g)].map(m=>m[1]);
  expect(assets.some(path=>path.endsWith('.js'))).toBe(true);
  expect(assets.some(path=>path.endsWith('.css'))).toBe(true);
  for (const path of assets) {
    const asset = await request.get(path);
    expect(asset.status()).toBe(200);
    expect(await asset.text()).not.toMatch(/演示控制|选择模拟身份|支付重试机制优化/);
  }
  for (const path of ['/index.html','/?library','/projects.html','/delivery.html']) {
    const response = await request.get(path);
    expect(response.status()).toBe(200);
    expect(await response.text()).not.toContain('/workbench/assets/');
  }
  for (const path of ['/api/unknown','/workbench/no-route','/workbench/p/missing.js','/workbench/assets/missing.js']) {
    expect((await request.get(path)).status()).toBe(404);
  }
  expect((await request.get('/api/projects')).status()).toBe(401);
  expect((await request.get('/api/account-session')).status()).toBe(401);
});

test('跨站写入不能替换或退出当前助手身份', async ({request}) => {
  const member = user();
  const current = await post(request, '/api/accounts', member);
  const headers = {Origin:'https://untrusted.invalid'};
  expect((await request.post('/api/account-session',{data:member,headers})).status()).toBe(403);
  expect((await request.delete('/api/account-session',{headers})).status()).toBe(403);
  expect(await (await request.get('/api/account-session')).json()).toEqual(current);
});

const button = (scope, name) => scope.getByRole('button',{name,exact:true});
const heading = (page, name) => page.getByRole('heading',{name,exact:true});
async function login(page, member) {
  await page.getByLabel('账号',{exact:true}).fill(member.account);
  await page.getByLabel('密码',{exact:true}).fill(member.password);
  await button(page,'登录').click();
}

test('助手登录、键盘切换和项目深链仅允许已加入的空间', async ({request, page}) => {
  const member = user();
  await post(request, '/api/accounts', member);
  const joined = await post(request, '/api/projects', {name:'支付中心'});
  await post(request, '/api/accounts', user());
  const pending = await post(request, '/api/projects', {name:'邀请中的项目'});
  await post(request, '/api/projects/'+pending.id+'/members',{account:member.account});
  await page.goto('/workbench/');
  await login(page, member);
  await expect(heading(page,'工作概览')).toBeVisible();
  await expect(page.getByRole('region',{name:'已加入项目'})).not.toContainText(pending.name);
  await expect(page.getByRole('region',{name:'待接受邀请'})).toContainText(pending.name);
  const switcher = button(page, '切换工作空间');
  await switcher.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog).not.toContainText(pending.name);
  await page.keyboard.press('Escape');
  await expect(switcher).toBeFocused();
  await switcher.press('Enter');
  await button(dialog, joined.name).press('Enter');
  await expect(heading(page,'项目概览')).toBeVisible();
  await expect(page).toHaveURL(new RegExp('/workbench/p/'+joined.id+'$'));
  await page.reload();
  await expect(heading(page, joined.name)).toBeVisible();
  await page.goto('/workbench/p/'+pending.id);
  await expect(page.getByRole('alert')).toContainText('无法访问该项目');
  await expect(page.locator('body')).not.toContainText(pending.name);
  await button(page, '返回个人空间').click();
  await expect(heading(page, '工作概览')).toBeVisible();
});

test('深浅色、跟随系统和窄屏导航可通过键盘操作', async ({page},info) => {
  const member = user();
  await post(page.request, '/api/accounts', member);
  await post(page.request, '/api/projects', {name:'订单中心'});
  await page.emulateMedia({colorScheme:'light'});
  await page.goto('/workbench/');
  await expect(heading(page,'工作概览')).toBeVisible();
  await page.screenshot({path:info.outputPath('desktop.png')});
  await button(page,'收起导航').press('Enter');
  await expect(button(page,'打开导航')).toBeVisible();
  for (const theme of ['浅色','深色','跟随系统']) {
    await button(page,'切换主题').press('Enter');
    await expect(page.locator('html')).toHaveAttribute('data-theme',theme);
  }
  await page.emulateMedia({colorScheme:'dark'});
  await expect(page.locator('html')).toHaveClass(/dark/);
  await page.setViewportSize({width:375,height:720});
  await button(page,'打开导航').press('Enter');
  await expect(button(page,'切换工作空间')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(button(page,'打开导航')).toBeFocused();
  await expect(button(page.locator('main'),'订单中心')).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await page.screenshot({path:info.outputPath('mobile-dark.png')});
});

test('跨标签退出、换号和浏览器后退都不会恢复旧项目', async ({page,context}) => {
  const owner = user(), other = user();
  await post(page.request,'/api/accounts',other);
  await post(page.request,'/api/accounts',owner);
  const project = await post(page.request,'/api/projects',{name:'旧账号的私有项目'});
  await page.goto('/workbench/');
  await button(page.locator('main'),project.name).click();
  await expect(heading(page,project.name)).toBeVisible();
  const second = await context.newPage();
  await second.goto('/workbench/');
  await button(second,'退出登录').click();
  for (const tab of [page,second]) {
    await expect(heading(tab,'登录研据')).toBeVisible();
    await expect(tab.locator('body')).not.toContainText(project.name);
  }
  await login(second,other);
  await expect(heading(second,'工作概览')).toBeVisible();
  await page.goBack();
  await expect(heading(page,'工作概览')).toBeVisible();
  await expect(page.locator('body')).not.toContainText(project.name);
  await expect(page.locator('body')).not.toContainText(owner.account);
});

test('退出后从历史恢复时不再展示项目，原始链接也需重新登录',async ({page})=>{
  await post(page.request,'/api/accounts',user());
  const project = await post(page.request,'/api/projects',{name:'受限项目'});
  const deep = '/workbench/p/'+project.id;
  await page.goto(deep);
  await expect(heading(page,project.name)).toBeVisible();
  await page.goto('/projects.html');
  await page.locator('#logout').click();
  await expect(page.getByLabel('密码',{exact:true})).toBeVisible();
  await page.goBack();
  if (new URL(page.url()).pathname === '/projects.html') await page.goBack();
  await expect(page).toHaveURL(new RegExp(deep+'$'));
  await expect(heading(page,'登录研据')).toBeVisible();
  await expect(page.locator('body')).not.toContainText(project.name);
  await page.goto(deep);
  await expect(heading(page,'登录研据')).toBeVisible();
  await expect(page.locator('body')).not.toContainText(project.name);
});
