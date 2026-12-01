import { test, expect } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  const version = { id: 'version-1', number: 1, filename: '交互测试.md', status: 'READY' };
  await page.route('**/api/manuals/example', route => route.fulfill({
    json: { id: 'example', filename: version.filename, status: version.status, latestAvailableVersion: version, versions: [version] },
  }));
  await page.goto('/?manual=example#search');
});

test('编辑输入撤下旧操作，延迟的响应不能恢复它；超长输入可缩短后提问', async ({ page }) => {
  let release;
  const delayed = new Promise(resolve => { release = resolve; });
  await page.route('**/passages?*', async route => {
    if (new URL(route.request().url()).searchParams.get('q') === '第二问') await delayed;
    await route.fulfill({ json: [] });
  });
  const input = page.getByLabel('检索正文');
  const search = page.getByRole('button', { name: '查找原文' });
  const ask = page.getByRole('button', { name: '用这句话提问' });
  await input.fill('第一问');
  await search.click();
  await expect(ask).toBeVisible();
  await input.fill('第二问');
  await expect(ask).toBeHidden();
  await search.click();
  const longQuery = '问'.repeat(501);
  await input.fill(longQuery);
  release();
  await expect(search).toBeEnabled();
  await expect(ask).toBeHidden();
  await search.click();
  await expect(page.getByRole('region', { name: '检索结果' })).toContainText('最多 500 字');
  await expect(input).toHaveValue(longQuery);
  await expect(ask).toBeHidden();
  await input.fill('当前的问题');
  await search.click();
  await page.route('**/questions', route => route.fulfill({ json: { text: '示例回答', citation: null } }));
  const sent = page.waitForRequest('**/questions');
  await ask.click();
  expect((await sent).postDataJSON().question).toBe('当前的问题');
});

test('等待回答时标明原因并禁用转提问，失败后也能发送搜索框中的问题', async ({ page }) => {
  let release;
  const delayed = new Promise(resolve => { release = resolve; });
  await page.route('**/questions', async route => {
    await delayed;
    await route.fulfill({ status: 502, body: '' });
  });
  await page.route('**/passages?*', route => route.fulfill({ json: [] }));
  await page.getByRole('link', { name: '提问', exact: true }).click();
  await page.getByLabel('你的问题').fill('第一问');
  await page.getByRole('button', { name: '发送问题' }).click();
  await page.getByRole('link', { name: '按关键词查原文' }).click();
  await page.getByLabel('检索正文').fill('第二问');
  await page.getByRole('button', { name: '查找原文' }).click();
  await expect(page.getByRole('button', { name: /正在回答上一个问题/ })).toBeDisabled();
  release();
  const ask = page.getByRole('button', { name: '用这句话提问' });
  await expect(ask).toBeEnabled();
  const sent = page.waitForRequest('**/questions');
  await ask.click();
  expect((await sent).postDataJSON().question).toBe('第二问');
});
