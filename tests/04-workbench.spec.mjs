import { acceptInvitation, removeMembership } from './membership.mjs';
import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';

const register = async api => {
  const account = 'm-' + randomUUID();
  const result = await api.post('/api/accounts', { data: { account, password: 'test-only-password' } });
  expect(result.status()).toBe(200);
  return result.json();
};
const projects = '/api/projects';
const button = (page, name) => page.getByRole('button', { name, exact: true });

test('撤回再邀请或重新加入后，旧确认无法接受新邀请或移除新关系', async ({ request, page }) => {
  await register(request);
  const { account } = await register(page.request);
  const { id } = await (await request.post(projects, { data: { name: '重复邀请' } })).json();
  const path = projects + '/' + id;
  const invite = async () => (await (await request.post(path + '/members', { data: { account } })).json()).membershipRevision;
  const headers = version => ({ 'X-Membership-Revision': version ?? 'missing' });
  const accept = version => page.request.post(path + '/accept', { data: {}, headers: headers(version) });
  const remove = (version, accepted) => request.delete(path + '/members/' + account, {
    headers: { ...headers(version), 'X-Expected-Accepted': String(accepted) },
  });
  const first = await invite();
  expect((await remove(first, false)).ok()).toBe(true);
  const second = await invite();
  expect((await accept(first)).status()).toBe(409);
  expect((await accept(second)).ok()).toBe(true);
  expect((await remove(second, true)).ok()).toBe(true);
  const third = await invite();
  expect((await accept(third)).ok()).toBe(true);
  expect((await remove(second, true)).status()).toBe(409);
  expect((await page.request.get(path)).status()).toBe(200);
});

test('项目创建者改名要核对旧值，直接请求不能自报角色或跨站改写', async ({ request, page }) => {
  const owner = await register(request);
  const { id } = await (await request.post(projects, { data: { name: '合成项目' } })).json();
  const path = projects + '/' + id;
  const data = { expectedName: '合成项目', name: '新名称', creator: owner.account };
  expect((await page.request.patch(path, { data })).status()).toBe(401);
  const guest = await register(page.request);
  const member = { account: guest.account };
  const headers = { Origin: 'https://untrusted.invalid' };
  expect((await request.patch(path, { data, headers })).status()).toBe(403);
  expect((await request.post(path + '/members', { data: member, headers })).status()).toBe(403);
  expect((await request.post(path + '/members', { data: member })).status()).toBe(200);
  expect((await request.post(path + '/members', { data: member })).status()).toBe(409);
  expect((await page.request.patch(path, { data })).status()).toBe(404);
  expect((await page.request.post(path + '/accept', { data: {}, headers })).status()).toBe(403);
  await acceptInvitation(page.request, path);
  expect((await page.request.post(path + '/accept', { data: {} })).status()).toBe(409);
  expect((await page.request.patch(path, { data: { ...data, creator: guest.account } })).status()).toBe(403);
  expect((await page.request.post(path + '/members', { data: { account: owner.account } })).status()).toBe(403);
  expect((await page.request.delete(path + '/members/' + owner.account)).status()).toBe(403);
  expect((await request.delete(path + '/members/' + owner.account)).ok()).toBe(false);
  expect((await request.delete(path + '/members/' + guest.account, { headers })).status()).toBe(403);
  // The owner started withdrawing an invitation before it was accepted. Do not remove a joined member.
  expect((await request.delete(path + '/members/' + guest.account,
    { headers: { 'X-Expected-Accepted': 'false' } })).status()).toBe(409);
  expect((await request.patch(path, { data, headers: { 'X-Session-Generation': guest.generation } })).status()).toBe(409);
  expect((await request.patch(path, { data })).status()).toBe(200);
  expect((await request.patch(path, { data: { ...data, name: '覆盖' } })).status()).toBe(409);
  expect(await (await page.request.get(path)).json()).toMatchObject({ name: '新名称', creator: owner.account });
});

test('创建项目、邀请并接受，移除后两个已打开的页面与历史都失效，再加入仍能读共享版本', async ({ browser, baseURL, page }, info) => {
  test.setTimeout(60000);
  const context = await browser.newContext({ baseURL });
  const guest = await context.newPage();
  const second = await context.newPage();
  try {
    await register(page.request);
    const user = await register(guest.request);
    await page.goto('/workbench/');
    await expect(page.getByRole('link', { name: '跳过引导，前往个人资料' })).toHaveAttribute('href', '/');
    await button(page, '创建项目').click();
    await page.getByLabel('项目名称').fill('原始名称');
    await button(page, '创建并进入').click();
    await expect(page.getByRole('heading', { name: '原始名称' })).toBeVisible();
    await button(page, '项目管理').click();
    await page.getByLabel('项目名称').fill('测试工作区');
    await button(page, '保存名称').click();
    await expect(page.getByRole('status')).toContainText('已保存项目名称');
    await page.getByLabel('受邀账号').fill(user.account);
    await button(page, '邀请成员').click();
    await expect(button(page, '撤回邀请 ' + user.account)).toBeVisible();
    await page.getByLabel('受邀账号').fill(user.account);
    await button(page, '邀请成员').click();
    await expect(page.getByRole('alert')).toContainText('已邀请');
    const [{ id }] = await (await page.request.get(projects)).json();
    const path = projects + '/' + id;
    const file = { filename: '合成.md', text: '保留原文' };
    expect((await page.request.post(path + '/documents', { data: file })).ok()).toBe(true);
    const before = await (await page.request.get(path + '/documents')).json();
    expect(before).toHaveLength(1);
    await guest.goto('/workbench/');
    await expect(guest.getByRole('region', { name: '已加入项目' })).not.toContainText('测试工作区');
    expect((await guest.request.get(path + '/documents')).status()).toBe(404);
    await button(guest, '接受邀请').click();
    await expect(guest.getByRole('heading', { name: '测试工作区' })).toBeVisible();
    await expect(button(guest, '项目管理')).toHaveCount(0);
    await second.goto('/workbench/p/' + id);
    await expect(second.getByRole('heading', { name: '测试工作区' })).toBeVisible();
    await expect(button(page, '移除 ' + user.account)).toBeVisible({ timeout: 10000 });
    await page.screenshot({ path: info.outputPath('members.png') });
    await button(page, '移除 ' + user.account).click();
    await button(page, '确认移除').click();
    for (const tab of [guest, second]) {
      await expect(tab.getByRole('alert')).toContainText('无法访问该项目', { timeout: 10000 });
      await expect(tab.locator('body')).not.toContainText('测试工作区');
    }
    await guest.goBack();
    await expect(guest.getByRole('heading', { name: '工作概览' })).toBeVisible();
    await expect(guest.locator('body')).not.toContainText('测试工作区');
    expect((await guest.request.get(path + '/documents')).status()).toBe(404);
    await page.getByLabel('受邀账号').fill(user.account);
    await button(page, '邀请成员').click();
    await button(guest, '接受邀请').click();
    await expect(guest.getByRole('heading', { name: '测试工作区' })).toBeVisible();
    expect(await (await guest.request.get(path + '/documents')).json()).toEqual(before);
  } finally {
    await guest.context().close();
  }
});

test('跨设备移除成员后旧项目页清空项目和预览，迟到原文不能恢复，重邀后可以重读', async ({ page, request }) => {
  await register(request);
  const { account } = await register(page.request);
  const { id } = await (await request.post(projects, { data: { name: '跨设备资料库' } })).json();
  const path = projects + '/' + id;
  const join = async () => {
    expect((await request.post(path + '/members', { data: { account } })).ok()).toBe(true);
    await acceptInvitation(page.request, path);
    await page.goto('/projects.html?project=' + id);
    await expect(page.locator('#title')).toHaveText('跨设备资料库');
    await expect(page.locator('#documents')).toContainText('共享条款.md');
    await button(page, '查看文档').click();
    await expect(page.locator('#preview')).toContainText('仅项目可见的条款');
  };
  expect((await request.post(path + '/documents', {
    data: { filename: '共享条款.md', text: '仅项目可见的条款' },
  })).ok()).toBe(true);
  await join();
  let release, ready;
  const held = new Promise(resolve => { release = resolve });
  const loaded = new Promise(resolve => { ready = resolve });
  await page.route('**/documents/*/versions/1', async route => {
    const response = await route.fetch();
    ready(response.status());
    await held;
    await route.fulfill({ response });
  }, { times: 1 });
  try {
    await button(page, '查看文档').click();
    expect(await loaded).toBe(200);
    await removeMembership(request, path, account);
    expect((await page.request.get(path + '/documents')).status()).toBe(404);
    await expect(page.locator('body')).not.toContainText(/跨设备资料库|共享条款|仅项目可见的条款/, { timeout: 10000 });
    release();
    await expect(page.getByRole('alert')).toContainText('无法访问该项目');
    await expect(page.locator('body')).not.toContainText(/跨设备资料库|共享条款|仅项目可见的条款/);
    await join();
  } finally { release() }
});

async function holdNext(page, pattern) {
  let ready;
  const loaded = new Promise(resolve => { ready = resolve; });
  await page.route(pattern, async route => {
    const response = await route.fetch();
    ready({ route, response });
  }, { times: 1 });
  return { loaded };
}

async function pausedMember(page, request) {
  const now = Date.now();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(now + 1000);
  await register(request);
  const { account, generation } = await register(page.request);
  const { id } = await (await request.post(projects, { data: { name: '旧页资料库' } })).json();
  const path = projects + '/' + id;
  const join = async () => {
    expect((await request.post(path + '/members', { data: { account } })).ok()).toBe(true);
    await acceptInvitation(page.request, path);
  };
  await join();
  return { account, generation, id, path, join };
}

// Catch even transient disclosure before a later request clears the DOM.
async function watchDisclosure(page) {
  await page.evaluate(() => {
    window.exposed = false;
    new MutationObserver(records => {
      for (const record of records) for (const node of record.addedNodes)
        if (/旧页资料库|每周四下午|仅项目可见的条款|old-run/.test(node.textContent)) window.exposed = true;
    }).observe(document.body, { childList: true, subtree: true });
  });
  return () => expect.poll(() => page.evaluate(() => window.exposed ? '已泄露' :
    document.body.textContent.includes('无法访问该项目') ? '已清空' : '等待复核'), { timeout: 8000 }).toBe('已清空');
}

for (const [change, title] of [
  ['移除', '旧项目页在下一轮轮询前拒绝迟到内容 · 移除'],
  ['移除后重新加入', '旧项目页在下一轮轮询前拒绝迟到内容 · 移除后重新加入'],
  ['同账号重新登录', '旧项目页在下一轮轮询前拒绝迟到内容 · 同账号重新登录'],
  ['移除且返回运行错误', '旧项目页在下一轮轮询前拒绝迟到内容 · 移除且返回运行错误'],
]) {
  test(title, async ({ page, request }) => {
    const { account, generation, id, path, join } = await pausedMember(page, request);
    expect((await request.post(path + '/documents', {
      data: { filename: '共享条款.md', text: '仅项目可见的条款' },
    })).ok()).toBe(true);
    await page.goto('/projects.html?project=' + id);
    await expect(page.locator('#business')).toContainText('全部业务');
    const expectCleared = await watchDisclosure(page);
    const documentRequest = await holdNext(page, '**/documents/*/versions/1');
    await button(page, '查看文档').click();
    const { route, response } = await documentRequest.loaded;
    expect(response.status()).toBe(200);
    expect(await response.text()).toContain('仅项目可见的条款');
    // A poll started before the content arrived must not authorize its display.
    const poll = await holdNext(page, url => url.pathname === path);
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    const earlier = await poll.loaded;
    expect(earlier.response.status()).toBe(200);
    try {
      if (change === '同账号重新登录') {
        const login = await page.request.post('/api/account-session', { data: { account, password: 'test-only-password' } });
        expect(login.ok()).toBe(true);
        expect((await login.json()).generation).not.toBe(generation);
      } else {
        await removeMembership(request, path, account);
        expect((await page.request.get(path + '/documents')).status()).toBe(404);
        if (change === '移除后重新加入') await join();
      }
      if (change === '移除且返回运行错误')
        await route.fulfill({ status: 503, headers: { 'X-Delivery-Run': 'old-run' }, body: '' });
      else await route.fulfill({ response });
      await expectCleared();
    } finally {
      await earlier.route.fulfill({ response: earlier.response }).catch(() => {});
    }
    await expect(page.locator('body')).not.toContainText(/旧页资料库|共享条款|仅项目可见的条款|old-run/);
    if (change === '移除后重新加入') {
      await page.reload();
      await button(page, '查看文档').click();
      await expect(page.locator('#preview')).toContainText('仅项目可见的条款');
    }
  });
}

for (const target of ['标题', '问答', '证据', '证据复核超时']) {
  test('旧项目页在下一轮轮询前拒绝迟到内容 · ' + target, async ({ page, request }) => {
    const { account, id, path } = await pausedMember(page, request);
    let url = '/projects.html?project=' + id, endpoint = path;
    if (target !== '标题') {
      expect((await request.post(path + '/documents', {
        data: { filename: '发布.md', text: '发布窗口在每周四下午。' },
      })).ok()).toBe(true);
      const chat = await (await page.request.post(path + '/questions', { data: { question: '发布窗口写了什么？' } })).json();
      expect(chat.answer).toContain('每周四下午');
      url += '&conversation=' + chat.id;
      endpoint += '/conversations/' + chat.id;
      if (target.startsWith('证据')) {
        endpoint = chat.citations[0].href;
        url += '&evidence=' + endpoint.split('/').at(-1);
      }
    }
    const held = await holdNext(page, u => u.pathname === endpoint);
    await page.goto(url);
    const { route, response } = await held.loaded;
    expect(response.status()).toBe(200);
    expect(await response.text()).toContain(target === '标题' ? '旧页资料库' : '每周四下午');
    const expectCleared = await watchDisclosure(page);
    const timeout = target === '证据复核超时';
    const check = timeout && await holdNext(page, u => u.pathname === path);
    if (!timeout) await removeMembership(request, path, account);
    await route.fulfill({ response });
    await expectCleared();
    if (timeout) {
      const late = await check.loaded;
      expect(late.response.status()).toBe(200);
      await late.route.fulfill({ response: late.response }).catch(() => {});
      await expect(page.locator('body')).not.toContainText('每周四下午');
    }
  });
}

test('旧项目页的撤回和接受只对所见邀请生效', async ({ page, request, browser, baseURL }) => {
  await register(page.request);
  const {account} = await register(request);
  const {id} = await (await page.request.post(projects, {data:{name:'旧页邀请'}})).json();
  const path = projects+'/'+id;
  const invite = () => page.request.post(path+'/members',{data:{account}});
  const remove = path+'/members?account='+encodeURIComponent(account);
  await invite();
  await page.goto('/projects.html?project='+id);
  await expect(button(page,'移除 '+account)).toBeVisible();
  await acceptInvitation(request, path);
  const stale = page.waitForResponse(r=>r.url().endsWith(remove) && r.request().method()==='DELETE');
  await button(page,'移除 '+account).click();
  expect((await stale).status()).toBe(409);
  expect((await request.get(path)).status()).toBe(200);
  await expect(page.locator('#members')).toContainText(account+' · 已加入');
  await button(page,'移除 '+account).click();
  await expect(page.locator('#members')).not.toContainText(account);
  await invite();
  const guest = await browser.newContext({baseURL,storageState:await request.storageState()});
  try {
    const tab = await guest.newPage();
    await tab.goto('/projects.html');
    await expect(button(tab,'接受邀请')).toBeVisible();
    await removeMembership(page.request, path, account);
    await invite();
    const old = tab.waitForResponse(r=>r.url().endsWith(path+'/accept'));
    await button(tab,'接受邀请').click();
    expect((await old).status()).toBe(409);
    expect((await request.get(path)).status()).toBe(404);
    await expect(tab.locator('#error')).toContainText('冲突');
    await button(tab,'接受邀请').click();
    await expect(tab).toHaveURL(new RegExp('project='+id));
  } finally { await guest.close(); }
});

test('跨设备移除后列表清除旧标题和入口，迟到列表不能覆盖新邀请', async ({ page, request }) => {
  await register(request);
  const { account } = await register(page.request);
  const { id } = await (await request.post(projects, { data: { name: '跨设备资料库' } })).json();
  const path = projects + '/' + id;
  const invite = async () => expect((await request.post(path + '/members', { data: { account } })).ok()).toBe(true);
  await invite();
  await acceptInvitation(page.request, path);
  await page.goto('/projects.html');
  const list = page.locator('#list');
  await expect(list).toContainText('跨设备资料库');
  await expect(button(page, '进入项目')).toBeVisible();

  let release, ready;
  const held = new Promise(resolve => { release = resolve });
  const loaded = new Promise(resolve => { ready = resolve });
  await page.route('**/api/projects', async route => {
    const response = await route.fetch();
    ready(response.status());
    await held;
    await route.fulfill({ response });
  }, { times: 1 });
  try {
    const refresh = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await refresh();
    expect(await loaded).toBe(200);
    await removeMembership(request, path, account);
    expect((await page.request.get(path + '/documents')).status()).toBe(404);
    await expect(list).toBeEmpty({ timeout: 10000 });
    await expect(button(page, '进入项目')).toHaveCount(0);
    expect((await request.patch(path, { data: { expectedName: '跨设备资料库', name: '重邀资料库' } })).ok()).toBe(true);
    await invite();
    await refresh();
    await expect(button(page, '接受邀请')).toBeVisible();
    const delayed = page.waitForResponse(async response => response.url().endsWith(projects)
      && (await response.text()).includes('跨设备资料库'));
    release();
    await delayed;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(list).not.toContainText('跨设备资料库');
    await expect(list).toContainText('重邀资料库');
    await expect(button(page, '进入项目')).toHaveCount(0);
    await button(page, '接受邀请').click();
    await expect(page.locator('#title')).toHaveText('重邀资料库');
  } finally { release() }
});

test('升级前没有版本的确认不能接受重邀或移除新成员', async ({ page, request }) => {
  await register(request);
  const { account } = await register(page.request);
  const { id } = await (await request.post(projects, { data: { name: '邀请版本' } })).json();
  const path = projects + '/' + id;
  const invite = async () => (await (await request.post(path + '/members', { data: { account } })).json()).membershipRevision;
  const original = await invite();
  await removeMembership(request, path, account);
  const current = await invite();
  expect(current).not.toBe(original);
  const stale = await page.request.post(path + '/accept', { data: {} });
  expect(stale.status()).toBe(409);
  expect((await page.request.get(path)).status()).toBe(404);
  await acceptInvitation(page.request, path);
  const endpoint = path + '/members/' + account;
  expect.soft((await request.delete(endpoint)).status()).toBe(409);
  expect.soft((await request.delete(endpoint, {
    headers: { 'X-Membership-Revision': current },
  })).status()).toBe(409);
  expect((await page.request.get(path)).status()).toBe(200);
});

test('工作台和旧项目页均能移除已注册的双点账号', async ({ page, request }) => {
  await register(page.request);
  const account = '..';
  expect((await request.post('/api/accounts', { data: { account, password: 'test-only-password' } })).status()).toBe(200);
  const { id } = await (await page.request.post(projects, { data: { name: '成员管理' } })).json();
  const path = projects + '/' + id;
  for (const legacy of [false, true]) {
    expect((await page.request.post(path + '/members', { data: { account } })).status()).toBe(200);
    await acceptInvitation(request, path);
    await page.goto(legacy ? '/projects.html?project=' + id : '/workbench/p/' + id);
    if (!legacy) await button(page, '项目管理').click();
    const removed = page.waitForResponse(r => r.request().method() === 'DELETE');
    await button(page, '移除 ' + account).click();
    if (!legacy) await button(page, '确认移除').click();
    expect((await removed).status()).toBe(200);
    expect((await request.get(path)).status()).toBe(404);
  }
});

test('成员复核挂起时清除工作台旧标题，迟到响应不能恢复', async ({ page, request }) => {
  await register(request);
  const { account } = await register(page.request);
  const { id } = await (await request.post(projects, { data: { name: '复核超时项目' } })).json();
  const path = projects + '/' + id;
  await request.post(path + '/members', { data: { account } });
  await acceptInvitation(page.request, path);
  await page.goto('/workbench/p/' + id);
  await expect(page.getByRole('heading', { name: '复核超时项目' })).toBeVisible();
  let release, ready;
  const waiting = new Promise(resolve => { release = resolve });
  const loaded = new Promise(resolve => { ready = resolve });
  await page.route('**/api/projects', async route => {
    const response = await route.fetch();
    ready(response.status());
    await waiting;
    await route.fulfill({ response }).catch(() => {});
  });
  try {
    expect(await loaded).toBe(200);
    await removeMembership(request, path, account);
    expect((await page.request.get(path)).status()).toBe(404);
    await expect(page.locator('body')).not.toContainText('复核超时项目', { timeout: 9000 });
  } finally { release(); }
  await expect(page.getByRole('alert')).toContainText('无法');
  await expect(page.locator('body')).not.toContainText('复核超时项目');
});
