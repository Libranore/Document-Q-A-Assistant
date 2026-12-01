import { test, expect } from '@playwright/test';

for (const ending of ['完成', '中断', '慢速完成']) {
  test(`逐项查实：等待时核对引用，${ending}时正确处理未查实事项`, async ({ page }) => {
    test.setTimeout(45000);
    await page.goto('/');
    const name = `渐进${ending}说明.md`;
    await page.getByLabel('选择 Markdown 手册').setInputFiles({name, mimeType:'text/markdown', buffer:Buffer.from('支付回调失败后最多重试 3 次。')});
    await page.getByRole('button', {name:'上传手册'}).click();
    await page.getByRole('listitem').filter({hasText:name}).getByText('提问', {exact:true}).click();
    await page.getByLabel('你的问题').fill(`支付回调重试次数、重试间隔和告警接收人？渐进${ending}`);
    await page.getByRole('button', {name:'发送问题'}).click();
    const answer = page.getByRole('region', {name:'回答',exact:true});
    await expect(answer).toContainText('正在查找手册');
    const supported = page.getByRole('region', {name:'有原文依据',exact:true});
    const missing = page.getByRole('region', {name:'本次未找到原文依据',exact:true});
    await expect(supported).toContainText('3 次', {timeout:1500});
    await expect(page.getByRole('button', {name:'发送问题'})).toBeDisabled();
    await expect(missing.getByRole('listitem')).toHaveCount(0);
    await supported.getByRole('link').click();
    await expect(page.locator('mark')).toHaveText('最多重试 3 次');
    await expect(page.locator('.source-passage')).toHaveText('支付回调失败后最多重试 3 次。');
    await page.getByRole('link', {name:'返回提问'}).click();
    if (ending !== '中断') {
      await expect(missing.getByRole('listitem')).toHaveText(['重试间隔', '告警接收人'], {timeout:35000});
    } else {
      await expect(answer).toContainText('查找未完成');
      await expect(missing.getByRole('listitem')).toHaveCount(0);
      await expect(supported.getByRole('link')).toHaveCount(1);
    }
    await expect(page.getByRole('button', {name:'发送问题'})).toBeEnabled();
  });
}
