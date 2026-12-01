import { test, expect } from '@playwright/test';

test('复合问题逐项分栏，缺失项不补写值或引用，已有引用可核对', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('选择 Markdown 手册').setInputFiles({
    name: '分栏支付手册.md', mimeType: 'text/markdown',
    buffer: Buffer.from('支付回调失败后最多重试 3 次。'),
  });
  await page.getByRole('button', { name: '上传手册' }).click();
  await page.getByRole('listitem').filter({ hasText: '分栏支付手册.md' }).getByText('提问', { exact: true }).click();
  await page.getByLabel('你的问题').fill('支付回调的重试次数、重试间隔和告警接收人分别是什么？');
  await page.getByRole('button', { name: '发送问题' }).click();
  const supported = page.getByRole('region', { name: '有原文依据', exact: true });
  const missing = page.getByRole('region', { name: '本次未找到原文依据', exact: true });
  await expect(supported).toContainText('重试次数');
  await expect(supported).toContainText('3 次');
  await expect(missing.getByRole('listitem')).toHaveText(['重试间隔', '告警接收人']);
  await expect(missing.getByRole('link')).toHaveCount(0);
  await supported.getByRole('link', { name: /分栏支付手册/ }).click();
  await expect(page.locator('mark')).toHaveText('最多重试 3 次');
  await expect(page.locator('.source-passage')).toHaveText('支付回调失败后最多重试 3 次。');
});

test('未检索到相关原文时仍逐项列出待确认事项', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('选择 Markdown 手册').setInputFiles({
    name: '无支付说明.md', mimeType: 'text/markdown', buffer: Buffer.from('每日备份数据库。'),
  });
  await page.getByRole('button', { name: '上传手册' }).click();
  await page.getByRole('listitem').filter({ hasText: '无支付说明.md' }).getByText('提问', { exact: true }).click();
  await page.getByLabel('你的问题').fill('支付回调的重试次数、重试间隔和告警接收人分别是什么？');
  await page.getByRole('button', { name: '发送问题' }).click();
  await expect(page.getByRole('region', { name: '本次未找到原文依据', exact: true }).getByRole('listitem'))
    .toHaveText(['重试次数', '重试间隔', '告警接收人']);
  await expect(page.getByRole('region', { name: '有原文依据', exact: true })).toContainText('本次没有找到可核对的原文');
  await expect(page.getByRole('region', { name: '回答', exact: true }).getByRole('link')).toHaveCount(0);
});
