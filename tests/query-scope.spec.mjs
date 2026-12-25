import { test, expect } from '@playwright/test';

test.use({ baseURL: 'http://127.0.0.1:18259' });

test('勾选三份限定证据，问全部可引用第四份', async ({ page }) => {
  const manuals = [
    ['范围支付说明.md', '支付回调失败后最多重试 3 次。'],
    ['范围订单.md', '订单更新时间为支付成功后 2 分钟。'],
    ['范围库存说明.md', '库存释放条件为订单取消。'],
    ['范围告警.md', '告警接收人为值班研发。'],
  ];
  await page.goto('/');
  for (const [name, body] of manuals) {
    const firstVersion = name === manuals[0][0] ? '支付回调失败后最多重试 7 次。' : body;
    await page.getByLabel('选择 Markdown 手册').setInputFiles({name, mimeType:'text/markdown', buffer:Buffer.from(firstVersion)});
    await page.getByRole('button', {name:'上传手册'}).click();
    await expect(page.getByRole('listitem').filter({hasText:name})).toContainText('可提问');
  }
  const payment = page.getByRole('listitem').filter({ hasText: manuals[0][0] });
  const chooser = page.waitForEvent('filechooser');
  await payment.getByRole('button', { name: '上传新版' }).click();
  await (await chooser).setFiles({name:'修订支付说明.md', mimeType:'text/markdown', buffer:Buffer.from(manuals[0][1])});
  await expect(payment).toContainText('v2');
  await expect(payment.getByText('可提问', { exact: true })).toBeVisible();
  for (const [name] of manuals.slice(0,3)) await page.getByRole('checkbox', {name:'选择 ' + name, exact:true}).check();
  await page.getByRole('button', {name:'询问所选手册'}).click();
  const scope = page.getByRole('region', {name:'本轮查询范围'});
  for (const [name] of manuals.slice(0,3)) await expect(scope).toContainText(name);
  await expect(scope).not.toContainText('范围告警.md');
  const question = '支付回调重试次数、订单更新时间、库存释放条件和告警接收人是什么？';
  await page.getByLabel('你的问题').fill(question);
  await page.getByRole('button', {name:'发送问题'}).click();
  const supported = page.getByRole('region', {name:'有原文依据', exact:true});
  await expect(page.getByRole('region', {name:'本次未找到原文依据', exact:true})).toContainText('告警接收人');
  await expect(supported).not.toContainText('值班研发');
  for (const [name, body] of manuals.slice(0,3)) {
    const version = name === manuals[0][0] ? 'v2' : 'v1';
    await expect(scope).toContainText(name + ' · ' + version);
    const citation = supported.getByRole('link', {name:new RegExp(name)});
    await expect(citation).toContainText(version);
    await citation.click();
    await expect(page.getByRole('region', {name:'引用原文'})).toContainText(name);
    await expect(page.locator('mark')).toHaveText(name === '范围支付说明.md' ? '最多重试 3 次' : body);
    await expect(page.locator('.source-passage')).toHaveText(body);
    await page.getByRole('link', {name:'返回提问'}).click();
  }
  await page.getByRole('link', {name:'文档管理'}).click();
  await page.getByRole('button', {name:'问全部文档'}).click();
  await expect(scope).toContainText('范围告警.md');
  await page.getByLabel('你的问题').fill(question);
  await page.getByRole('button', {name:'发送问题'}).click();
  await expect(supported).toContainText('值班研发');
  await supported.getByRole('link', {name:/范围告警/}).click();
  await expect(page.locator('mark')).toHaveText('告警接收人为值班研发。');
});

test('问全部排除尚未就绪手册，回答期间就绪也不改变本轮范围', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('选择 Markdown 手册').setInputFiles({
    name:'已就绪范围.md', mimeType:'text/markdown', buffer:Buffer.from('支付回调失败后最多重试 3 次。'),
  });
  await page.getByRole('button', {name:'上传手册'}).click();
  await expect(page.getByRole('listitem').filter({hasText:'已就绪范围.md'})).toContainText('可提问');
  await page.getByLabel('选择 Markdown 手册').setInputFiles({
    name:'处理中范围.md', mimeType:'text/markdown', buffer:Buffer.from('支付回调待处理的说明。'),
  });
  await page.getByRole('button', {name:'上传手册'}).click();
  await expect(page.getByRole('checkbox', {name:'选择 处理中范围.md', exact:true})).toBeDisabled();
  await page.route('**/api/questions', async route => {
    expect(route.request().postDataJSON().all).toBe(true);
    const response = await route.fetch();
    // Keep the answer in flight until the newly uploaded manual has become ready.
    await new Promise(resolve => setTimeout(resolve, 3000));
    await route.fulfill({response});
  }, {times: 1});
  await page.getByRole('button', {name:'问全部文档'}).click();
  await expect(page.getByRole('region', {name:'本轮查询范围'})).not.toContainText('处理中范围.md');
  await page.getByLabel('你的问题').fill('支付回调重试次数？');
  await page.getByRole('button', {name:'发送问题'}).click();
  await page.waitForTimeout(1500);
  await expect(page.getByRole('button', {name:'发送问题'})).toBeDisabled();
  await expect(page.getByRole('region', {name:'有原文依据', exact:true})).toContainText('3 次');
  await expect(page.getByRole('region', {name:'本轮查询范围'})).not.toContainText('处理中范围.md');
  await page.getByRole('button', {name:'发送问题'}).click();
  await expect(page.getByRole('region', {name:'本轮查询范围'})).toContainText('处理中范围.md');
  await expect(page.getByRole('region', {name:'有原文依据', exact:true})).toContainText('3 次');
});
