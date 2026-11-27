import { test, expect } from '@playwright/test';

test('单问支付接入手册，回答和高亮引用均来自支付回调段', async ({ page }) => {
  await page.goto('/');
  for (const [name, text] of [
    ['渠道手册.md', '支付回调最多重试 9 次。'],
    ['支付接入手册.md', '支付查询失败后最多重试 15 次。\n\n支付回调失败后最多重试 3 次。\n\n订单核对需等待 7 分钟。'],
  ]) {
    await page.getByLabel('选择 Markdown 手册').setInputFiles({
      name, mimeType: 'text/markdown', buffer: Buffer.from(text),
    });
    await page.getByRole('button', { name: '上传手册' }).click();
    await expect(page.getByRole('listitem').filter({ hasText: name })).toContainText('可提问');
  }
  await page.getByRole('listitem').filter({ hasText: '支付接入手册.md' }).getByText('提问', { exact: true }).click();
  await page.getByLabel('你的问题').fill('支付回调最多会重试多少次？', { timeout: 3000 });
  await page.getByRole('button', { name: '发送问题' }).click();
  const answer = page.getByRole('region', { name: '回答', exact: true });
  await expect(answer).toContainText('3 次');
  await answer.getByRole('link', { name: /支付接入手册/ }).click();
  await expect(page.getByRole('heading', { name: '支付接入手册.md' })).toBeVisible();
  await expect(page.locator('mark')).toHaveText('支付回调失败后最多重试 3 次。');
  await expect(page.getByText('支付查询失败后最多重试 15 次。', { exact: true })).toBeVisible();
  await expect(page.getByText('订单核对需等待 7 分钟。', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: '返回提问' }).click();
  await page.getByLabel('你的问题').fill('支付回调的错误引用');
  await page.getByRole('button', { name: '发送问题' }).click();
  await expect(answer).toContainText('无法提供可核对的回答');
  await expect(answer.getByRole('link')).toHaveCount(0);
});
