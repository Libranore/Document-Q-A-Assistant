import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';

test('临时故障后刷新，使用保留的原文件重试同一份手册', async ({ page }) => {
  const filename = '发布恢复-' + randomUUID() + '.md';
  const body = 'RETRY-FIXTURE 发布窗口为十分钟。';
  await page.goto('/');
  await page.getByLabel('选择 Markdown 手册').setInputFiles({
    name: filename, mimeType: 'text/markdown', buffer: Buffer.from('# 发布时间\n\n' + body),
  });
  await page.getByRole('button', { name: '上传手册' }).click();
  const row = page.getByRole('listitem').filter({ hasText: filename });
  const detail = await row.getByRole('link', { name: filename }).getAttribute('href');
  await expect(row).toContainText('处理服务暂时不可用');
  await expect(row.getByRole('link', { name: '提问' })).toHaveCount(0);
  await page.reload();
  await row.getByRole('button', { name: '重试' }).click();
  await expect(row).toContainText('可提问');
  await expect(row.getByRole('link', { name: filename })).toHaveAttribute('href', detail);
  await row.getByRole('link', { name: '提问' }).click();
  await page.getByRole('link', { name: '按关键词查原文' }).click();
  await page.getByLabel('检索正文').fill('发布窗口');
  await page.getByRole('button', { name: '查找原文' }).click();
  await expect(page.getByRole('region', { name: '检索结果' })).toHaveText(body);
});
