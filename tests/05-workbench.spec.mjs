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
  const authorize = returnTo => request.post('/api/gitlab/authorize', { params: { returnTo }, data: {} });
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
  expect((await second.post('/api/gitlab/token', { data })).ok()).toBeTruthy();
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
