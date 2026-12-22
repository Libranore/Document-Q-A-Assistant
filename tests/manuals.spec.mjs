import { test, expect } from '@playwright/test';

test('上传两份手册，刷新处理中记录，分别打开详情并检索正文', async ({ page }) => {
  await page.goto('/');
  for (const [name, body] of [['支付.md', '支付回调重试三次。'], ['库存.md', '库存冻结十五分钟。']]) {
    await page.getByLabel('选择 Markdown 手册').setInputFiles({
      name, mimeType: 'text/markdown', buffer: Buffer.from('# 说明\n\n' + body),
    });
    await page.getByRole('button', { name: '上传手册' }).click();
    const row = page.getByRole('listitem').filter({ has: page.getByRole('link', { name, exact: true }) });
    await expect(row).toContainText('已接收');
    await expect(row).toContainText('处理中');
    const detail = await row.getByRole('link', { name }).getAttribute('href');
    await expect(row.getByRole('link', { name: '提问' })).toHaveCount(0);
    await page.route('**/api/manuals', route => route.abort(), { times: 1 });
    await page.reload();
    await expect(row).toContainText('可提问');
    await expect(row.getByRole('link', { name })).toHaveAttribute('href', detail);
    await row.getByRole('link', { name }).click();
    await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
    await page.getByRole('link', { name: '提问', exact: true }).click();
    await page.getByRole('link', { name: '按关键词查原文' }).click();
    await page.getByLabel('检索正文').fill(name.slice(0, 2));
    await page.getByRole('button', { name: '查找原文' }).click();
    await expect(page.getByRole('region', { name: '检索结果' })).toContainText(body);
    await page.getByRole('link', { name: '文档管理' }).click();
  }
  for (const name of ['支付.md', '库存.md']) {
    await expect(page.getByRole('link', { name, exact: true })).toHaveCount(1);
  }
});

test('只有 UTF-8 字节序标记和空白的文件需要更换', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('选择 Markdown 手册').setInputFiles({
    name: '空白.md', mimeType: 'text/markdown', buffer: Buffer.from('\uFEFF\n\u00A0'),
  });
  await page.getByRole('button', { name: '上传手册' }).click();
  const row = page.getByRole('listitem').filter({ hasText: '空白.md' });
  await expect(row).toContainText('正文为空，请更换文件重新上传');
  await expect(row.getByRole('button', { name: '重试' })).toHaveCount(0);
  await expect(row.getByRole('link', { name: '提问' })).toHaveCount(0);
});

test('单人启动访问工作台及项目深链均回到原手册，无登录循环', async ({page}) => {
  for (const path of ['/workbench/', '/workbench/p/aa101010-bb12-cc34-dd56-ee0000000010']) {
    await page.goto(path);
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByLabel('选择 Markdown 手册')).toBeAttached();
    await expect(page.getByLabel('密码')).toHaveCount(0);
  }
});
