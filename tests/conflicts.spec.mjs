import { test, expect } from '@playwright/test';

async function openManuals(page, suffix = '', condition = '', secondEnvironment = '生产环境') {
  const manuals = [
    ['冲突甲' + suffix + '说明.md', '生产环境支付回调最多重试 3 次。'],
    ['冲突乙' + suffix + '说明.md', secondEnvironment + '支付回调最多重试 5 次。'],
  ];
  await page.goto('/');
  for (const [name, text] of manuals) {
    await page.getByLabel('选择 Markdown 手册').setInputFiles({name, mimeType:'text/markdown', buffer:Buffer.from(condition + text)});
    await page.getByRole('button', {name:'上传手册'}).click();
    await expect(page.getByRole('listitem').filter({hasText:name})).toContainText('可提问');
    await page.getByRole('checkbox', {name:'选择 ' + name, exact:true}).check();
  }
  await page.getByRole('button', {name:'询问所选手册'}).click();
  return manuals;
}

test('同一条件下冲突的两处原文均可核对，实际生效次数仍待确认', async ({page}) => {
  const manuals = await openManuals(page);
  await page.getByLabel('你的问题').fill('生产环境支付回调实际生效的重试次数是多少？');
  await page.getByRole('button', {name:'发送问题'}).click();
  const left = page.getByRole('region', {name:'有原文依据',exact:true});
  const right = page.getByRole('region', {name:'本次未找到原文依据',exact:true});
  await expect(left).toContainText('来源存在冲突');
  await expect(left).toContainText('3 次');
  await expect(left).toContainText('5 次');
  await expect(right).toContainText('无法');
  await expect(right).toContainText('实际生效');
  await expect(right).toContainText('重试次数');
  await expect(right.getByRole('link')).toHaveCount(0);
  for (const [name,text] of manuals) {
    await left.getByRole('link', {name:new RegExp(name)}).click();
    await expect(page.getByRole('region', {name:'引用原文'})).toContainText(name);
    await expect(page.locator('mark')).toHaveText(text);
    await page.getByRole('link', {name:'返回提问'}).click();
  }
});

for (const fault of ['错误冲突引用', '重复冲突引用']) {
  test(fault + '不能展示为已核对的冲突', async ({page}) => {
    await openManuals(page, fault);
    await page.getByLabel('你的问题').fill('生产环境支付回调实际生效的重试次数是多少？' + fault);
    await page.getByRole('button', {name:'发送问题'}).click();
    const answer = page.getByRole('region', {name:'回答',exact:true});
    await expect(answer).toContainText('查找未完成');
    await expect(answer.getByRole('link')).toHaveCount(0);
    await expect(answer).not.toContainText('来源存在冲突');
  });
}

test('悬停跨手册差异后可分别打开两份首版的上下文与差异文字', async ({ page }) => {
  const manuals = await openManuals(page, '预览', '仅在收到 HTTP 5xx 时适用。\n\n先记录回调日志。\n\n');
  await page.getByLabel('你的问题').fill('生产环境支付回调实际生效的重试次数是多少？');
  await page.getByRole('button', { name: '发送问题' }).click();
  const answer = page.getByRole('region', { name: '回答', exact: true });
  for (const [name, text] of manuals) {
    await answer.getByRole('button', { name: '3', exact: true }).hover({ timeout: 5000 });
    const preview = answer.getByRole('region', { name: '差异出处' });
    await expect(preview.getByRole('link')).toHaveCount(2);
    const entry = preview.getByRole('link', { name: new RegExp(name) });
    await expect(entry).toContainText('v1（首版） · 第 3 段');
    await expect(entry).toContainText('仅在收到 HTTP 5xx 时适用。');
    await expect(entry).toContainText(text);
    await entry.click();
    await expect(page.locator('mark')).toHaveText(text.match(/\d+/)[0]);
    await expect(page.getByRole('region', { name: '引用原文' })).toContainText(name);
    await page.getByRole('link', { name: '返回提问' }).click();
  }
});

test('不同适用条件可逐条预览并保留各自结论', async ({ page }) => {
  const manuals = await openManuals(page, '分环境', '', '测试环境');
  await page.getByLabel('你的问题').fill('支付回调在生产和测试环境分别重试几次？');
  await page.getByRole('button', { name: '发送问题' }).click();
  const answer = page.getByRole('region', { name: '回答', exact: true });
  await expect(answer).toContainText('测试环境支付回调最多重试 5 次。');
  await expect(answer).not.toContainText('来源存在冲突');
  await answer.getByRole('button', { name: '3', exact: true }).hover();
  const preview = answer.getByRole('region', { name: '差异出处' });
  for (const [name, quote] of manuals) await expect(preview.getByRole('link', { name: new RegExp(name) })).toContainText(quote);
  await preview.getByRole('link', { name: /冲突乙/ }).click();
  await expect(page.locator('mark')).toHaveText('5');
});
