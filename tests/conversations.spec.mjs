import {test,expect} from '@playwright/test';

test('追问沿用支付回调主题，刷新及新浏览器恢复两轮问答和旧引用', async ({page,browser}) => {
  await page.goto('/');
  await page.getByLabel('选择 Markdown 手册').setInputFiles({name:'会话支付说明.md',mimeType:'text/markdown',buffer:Buffer.from('支付回调最多重试 3 次。\n\n支付回调每次重试间隔 30 秒。\n\n库存同步间隔 5 分钟。')});
  await page.getByRole('button',{name:'上传手册'}).click();
  await page.getByRole('listitem').filter({hasText:'会话支付说明.md'}).getByText('提问',{exact:true}).click();
  await page.getByLabel('你的问题').fill('支付回调最多重试多少次？');
  await page.getByRole('button',{name:'发送问题'}).click();
  await expect(page.getByRole('region',{name:'回答',exact:true})).toContainText('3 次');
  await expect(page.getByRole('button',{name:'发送问题'})).toBeEnabled();
  await page.getByLabel('你的问题').fill('那每次隔多久？');
  await page.getByRole('button',{name:'发送问题'}).click();
  await expect(page.getByRole('region',{name:'回答',exact:true})).toContainText('30 秒');
  await expect(page.getByRole('button',{name:'发送问题'})).toBeEnabled();
  await page.reload();
  await expect(page.getByRole('region',{name:'历史问答'})).toContainText('支付回调最多重试多少次？');
  await expect(page.getByRole('region',{name:'历史问答'})).toContainText('3 次');
  await expect(page.getByRole('region',{name:'回答',exact:true})).toContainText('30 秒');
  await expect(page.getByText('那每次隔多久？',{exact:true})).toBeVisible();
  await page.getByRole('region',{name:'历史问答'}).getByRole('link').click();
  await expect(page.locator('mark')).toHaveText('最多重试 3 次');
  await expect(page.locator('.source-passage')).toHaveText('支付回调最多重试 3 次。');
  await page.getByRole('link',{name:'返回提问'}).click();
  await page.getByRole('region',{name:'回答',exact:true}).getByRole('link').click();
  await expect(page.locator('mark')).toHaveText('支付回调每次重试间隔 30 秒。');
  await page.getByRole('link',{name:'返回提问'}).click();
  const context=await browser.newContext();
  const restored=await context.newPage();
  await restored.goto(page.url());
  await expect(restored.getByRole('region',{name:'历史问答'})).toContainText('3 次');
  await restored.getByLabel('你的问题').fill('那每次隔多久？');
  await restored.getByRole('button',{name:'发送问题'}).click();
  await expect(restored.getByRole('region',{name:'回答',exact:true})).toContainText('30 秒');
  await context.close();
});

for (const ending of ['完成', '中断']) {
  test(`回答中刷新可恢复已确认引用和${ending}状态`, async ({page}) => {
    await page.goto('/');
    const name = `恢复流${ending}.md`;
    await page.getByLabel('选择 Markdown 手册').setInputFiles({name,mimeType:'text/markdown',buffer:Buffer.from('支付回调最多重试 3 次。')});
    await page.getByRole('button',{name:'上传手册'}).click();
    await page.getByRole('listitem').filter({hasText:name}).getByText('提问',{exact:true}).click();
    await page.getByLabel('你的问题').fill(`支付回调重试次数、重试间隔？渐进${ending}`);
    await page.getByRole('button',{name:'发送问题'}).click();
    await expect(page.getByRole('region',{name:'回答',exact:true})).toContainText('3 次');
    await page.reload();
    const answer=page.getByRole('region',{name:'回答',exact:true});
    await expect(answer).toContainText('3 次');
    await expect(page.getByRole('button',{name:'发送问题'})).toBeEnabled({timeout:10000});
    if (ending === '中断') await expect(answer).toContainText('查找未完成');
    await page.reload();
    await expect(answer.getByRole('link')).toHaveCount(1);
    await answer.getByRole('link').click();
    await expect(page.locator('mark')).toHaveText('最多重试 3 次');
    await expect(page.locator('.source-passage')).toHaveText('支付回调最多重试 3 次。');
  });
}
