import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';

async function post(api, url, data = {}) {
  const response = await api.post(url, { data });
  expect(response.status()).toBe(200);
  return response.json();
}
async function register(api) {
  const account = 'review-' + randomUUID();
  await post(api, '/api/accounts', { account, password: 'example-only' });
  return account;
}
async function approve(api, root, secret, repo, id, iid, digit, day, action = 'approved') {
  const response = await api.post(root + '/gitlab-events', {
    headers: { 'X-Gitlab-Token': secret },
    data: { object_kind: 'merge_request', project: { id, path_with_namespace: repo }, user: { username: 'lead' },
      object_attributes: { iid, action, actioned_at: day.includes('T') ? day : day + 'T08:00:00Z', last_commit: { id: digit.repeat(40) } } },
  });
  expect(response.ok()).toBe(true);
}

test('同号 MR 按仓库与历史截止时间核对，个人批准不等于正式批准，同名资料只在本项目出现', async ({ request }) => {
  test.setTimeout(60000);
  await register(request);
  const root = '/api/projects/' + (await post(request, '/api/projects', { name: '结算' })).id;
  const other = '/api/projects/' + (await post(request, '/api/projects', { name: '另一个项目' })).id;
  await post(request, root + '/documents', { filename: '规则.md', text: '结算规则' });
  await post(request, other + '/documents', { filename: '规则.md', text: '另一项目的资料' });
  await post(request, '/api/gitlab/token', { token: 'pat-923' });
  const link = await post(request, root + '/repositories', { repositoryIds: [21, 31] });
  await post(request, root + '/sync');
  const url = root + '/decision-review';
  async function read(asOf) {
    const result = await request.get(url, { params: asOf ? { asOf } : {} });
    expect(result.status()).toBe(200);
    expect(result.headers()['cache-control']).toContain('no-store');
    return (await result.json()).entries;
  }
  const before = await read('2026-04-03');
  expect(before.filter(e => e.ref.mr === 12).map(e => e.ref.repository).sort()).toEqual(['team/frontend', 'team/pay']);
  expect(before.filter(e => e.category === 'approved')).toEqual([]);
  await approve(request, root, link.hookSecrets[21], 'team/pay', 21, 12, 'b', '2026-04-04');
  expect(await read('2026-04-03')).toEqual(before);
  expect((await read('2026-04-04')).filter(e => e.category === 'approved')).toMatchObject([
    { ref: { mr: 12, repository: 'team/pay', sha: 'b'.repeat(40) } },
  ]);
  const current = await read();
  expect(JSON.stringify(current)).toContain('结算规则');
  expect(JSON.stringify(current)).not.toContain('另一项目的资料');
  expect((await request.get(url + '?asOf=bad')).status()).toBe(400);
  expect((await request.get(url, { headers: { 'X-Session-Generation': 'stale' } })).status()).toBe(409);
});

test('在项目按小业务查证原需求、建议与批准，撤权清除已展开版本', async ({ page, request }, info) => {
  test.setTimeout(75000);
  const api = page.request;
  await register(api);
  const { id } = await post(api, '/api/projects', { name: '跨模块决定' });
  const root = '/api/projects/' + id;
  const { hookSecret } = await post(api, root + '/repository', { repository: 'team/collab' });
  await post(api, root + '/connection', { token: 'full-' + randomUUID() });
  await approve(api, root, hookSecret, 'team/collab', 12, 1, '1', '2026-03-04');
  const member = await register(request);
  await post(api, root + '/members', { account: member });
  await post(request, root + '/accept');
  await post(request, root + '/connection', { token: 'limited-' + randomUUID() });
  const restricted = await (await request.get(root + '/decision-review')).json();
  expect(JSON.stringify(restricted)).not.toContain('银杏');
  expect(restricted.entries.some(e => e.ref.mr === 2)).toBe(true);
  expect(restricted.entries.some(e => e.category === 'approved' || e.ref.mr === 1)).toBe(false);
  await page.goto('/workbench/p/' + id);
  await page.getByRole('button', { name: '需求与决定' }).click({ timeout: 10000 });
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('小业务').selectOption('payments');
  await dialog.getByLabel('截止日期').fill('2026-03-03');
  await dialog.getByRole('button', { name: '查证' }).click();
  const approved = dialog.getByRole('region', { name: '已批准的决定' });
  await expect(approved).toContainText('暂无');
  await expect(dialog.getByRole('region', { name: '原需求' })).toContainText('银杏');
  await expect(dialog.getByRole('region', { name: '修改建议' })).toContainText('降低调试成本');
  await dialog.getByLabel('截止日期').fill('2026-03-04');
  await dialog.getByRole('button', { name: '查证' }).click();
  await expect(approved).toContainText('3 次');
  await expect(approved).not.toContainText('降低调试成本');
  await approved.getByText('查看依据').first().click();
  await expect(approved).toContainText('1'.repeat(40));
  await page.screenshot({ path: info.outputPath('decisions.png') });
  expect((await api.delete(root + '/connection')).ok()).toBe(true);
  await expect(dialog).not.toContainText('银杏', { timeout: 12000 });
  await expect(dialog).not.toContainText('production.md');
  await expect(dialog).not.toContainText('team/collab');
});

test('当前规则撤销不继承旧批准，慢核权期间撤销前仓只保留后仓，单仓失败提示覆盖不足', async ({ request }) => {
  test.setTimeout(60000);
  await register(request);
  const root = '/api/projects/' + (await post(request, '/api/projects', { name: '规则复核' })).id;
  const git = 'http://127.0.0.1:18173';
  const control = (repo, mode) => git + '/source-state?user=967&repo=' + repo + '&mode=' + mode;
  await request.post(control('branches', 'update'));
  await post(request, '/api/gitlab/token', { token: 'pat-967' });
  await post(request, root + '/repositories', { repositoryIds: [21, 31] });
  await post(request, root + '/sync');
  const read = async () => {
    const response = await request.get(root + '/decision-review');
    expect(response.status()).toBe(200);
    return response.json();
  };
  const approved = async () => (await read()).entries.filter(e => e.category === 'approved').map(e => e.ref.repository);
  expect(await approved()).toContain('team/pay');
  await request.post(control('no-rules', 'update'));
  expect.soft(await approved()).not.toContain('team/pay');
  await request.delete(control('no-rules', 'update'));
  await request.post(control('pending', 'update'));
  expect.soft(await approved()).not.toContain('team/pay');
  const hold = git + '/hold-repository?key=967/31';
  await request.put(hold);
  const pending = read();
  try {
    await expect.poll(async () => (await (await request.get(hold)).json()).reading).toBe(true);
    await request.post(control(21, 'revoke'));
  } finally {
    await request.delete(hold);
  }
  const result = await pending;
  expect.soft(result.entries.some(e => e.ref.repository === 'team/pay')).toBe(false);
  expect(result.entries.some(e => e.ref.repository === 'team/frontend')).toBe(true);
  await request.delete(control(21, 'revoke'));
  await request.post(control('metadata-offline-21', 'update'));
  const unavailable = await read();
  expect(unavailable.entries.some(e => e.ref.repository === 'team/frontend')).toBe(true);
  expect(unavailable.partial).toBe(true);
  await request.delete(control('metadata-offline-21', 'update'));
  await request.post(control(21, 'fail'));
  await post(request, root + '/sync');
  const failed = await read();
  expect(failed.entries.some(e => e.ref.repository === 'team/frontend')).toBe(true);
  expect(failed.partial).toBe(true);
});

test('上海日界前批准、午夜撤回，实时否决先于撤批事件且只影响对应仓库',async({request:api})=>{
  test.setTimeout(90000);
  await register(api);
  const root='/api/projects/'+(await post(api,'/api/projects',{name:'日界审批'})).id;
  await post(api,'/api/gitlab/token',{token:'pat-925'});
  const {hookSecrets}=await post(api,root+'/repositories',{repositoryIds:[21,31]});
  await post(api,root+'/sync');
  const entries=async asOf=>{
    const response=await api.get(root+'/decision-review',{params:asOf?{asOf}:{}});
    expect(response.status()).toBe(200);
    return (await response.json()).entries.filter(e=>e.category==='approved').sort((a,b)=>a.ref.repository.localeCompare(b.ref.repository));
  };
  const before='2026-04-03T23:59:59+08:00';
  await approve(api,root,hookSecrets[21],'team/pay',21,12,'b',before);
  await approve(api,root,hookSecrets[31],'team/frontend',31,12,'a',before);
  const atDate=await entries('2026-04-03');
  expect(atDate).toMatchObject(['team/frontend','team/pay'].map((repository,i)=>({
    ref:{repository,mr:12,sha:(i?'b':'a').repeat(40)},actor:'lead',rules:'',observed:'2026-04-03T15:59:59Z',
  })));
  expect(await entries('2026-04-03T15:59:59Z')).toEqual(atDate);
  expect(await entries('2026-04-03T15:59:58Z')).toEqual([]);
  expect(await entries()).toEqual(atDate);
  const url='http://127.0.0.1:18173/source-state?user=925&repo=withdraw-pay&mode=update';
  await api.post(url);
  try {
    expect.soft(await entries()).toEqual([atDate[0]]);
    expect(await entries('2026-04-03')).toEqual(atDate);
    await approve(api,root,hookSecrets[21],'team/pay',21,12,'b','2026-04-04T00:00:00+08:00','unapproved');
    expect(await entries('2026-04-03T16:00:00Z')).toEqual([atDate[0]]);
    expect(await entries('2026-04-04')).toEqual([atDate[0]]);
    expect(await entries('2026-04-03')).toEqual(atDate);
  } finally {await api.delete(url);}
});
