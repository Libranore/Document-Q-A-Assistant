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
  await expect(page.getByLabel('你的问题')).toBeVisible();
  await expect(page.getByLabel('检索正文')).toBeHidden();
  await page.getByRole('link', { name: '按关键词查原文' }).click();
  await page.getByLabel('检索正文').fill('支付回调最多会重试多少次？');
  await page.getByRole('button', { name: '查找原文' }).click();
  await page.getByRole('button', { name: '用这句话提问' }).click();
  await expect(page.getByLabel('你的问题')).toHaveValue('支付回调最多会重试多少次？');
  const answer = page.getByRole('region', { name: '回答', exact: true });
  await expect(answer).toContainText('3 次');
  await answer.getByRole('link', { name: /支付接入手册/ }).click();
  await expect(page.getByRole('heading', { name: '支付接入手册.md' })).toBeVisible();
  await expect(page.locator('mark')).toHaveText('最多重试 3 次');
  await expect(page.locator('.source-passage')).toHaveText('支付回调失败后最多重试 3 次。');
  await expect(page.locator('#source-text')).toContainText('支付查询失败后最多重试 15 次。');
  await expect(page.locator('#source-text')).toContainText('订单核对需等待 7 分钟。');
  await page.getByRole('link', { name: '返回提问' }).click();
  await page.getByLabel('你的问题').fill('支付回调的错误引用');
  await page.getByRole('button', { name: '发送问题' }).click();
  await expect(answer).toContainText('无法提供可核对的回答');
  await expect(answer.getByRole('link')).toHaveCount(0);
});

test('根据父标题查找正文，在紧邻的章节中只高亮引用行', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('选择 Markdown 手册').setInputFiles({
    name: '章节手册.md', mimeType: 'text/markdown',
    buffer: Buffer.from('## 支付回调\n\n### 失败处理\n\n最多重试 3 次。\n## 对账\n最多重试 8 次。'),
  });
  await page.getByRole('button', { name: '上传手册' }).click();
  await page.getByRole('listitem').filter({ hasText: '章节手册.md' }).getByText('提问', { exact: true }).click();
  await page.getByLabel('你的问题').fill('支付回调次数？');
  await page.getByRole('button', { name: '发送问题' }).click();
  await page.getByRole('region', { name: '回答', exact: true }).getByRole('link', { name: /章节手册/ }).click({timeout: 4000});
  await expect(page.locator('mark')).toHaveText('最多重试 3 次');
  await page.reload();
  await expect(page.locator('mark')).toHaveText('最多重试 3 次');
  await expect(page.getByRole('region', { name: '引用原文' })).toContainText('最多重试 8 次。');
});
