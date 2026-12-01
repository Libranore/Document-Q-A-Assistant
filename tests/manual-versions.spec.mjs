import { expect, test } from '@playwright/test';

function markdown(name, text) {
  return { name, mimeType: 'text/markdown', buffer: Buffer.from(text) };
}

async function appendVersion(page, container, name, text) {
  const chooser = page.waitForEvent('filechooser');
  await container.getByRole('button', { name: '上传新版', exact: true }).click();
  await (await chooser).setFiles(markdown(name, text));
}

test('原会话地址中的普通及冲突引用在升级、追加新版后仍打开首版', async ({ page }) => {
  // Bookmarks saved alongside the v1 workspace in legacy-workspace.sql.
  const first = '24a0e2f0-e1c1-4ef9-aae2-4758f4da91a0';
  const second = '377a2156-5a4f-406f-ae50-2be2f29c3e0c';
  const ordinary = '/?manual=' + first + '&conversation=db9ea69a-0e02-4e32-b44d-0003b5eb1500#ask';
  const conflict = '/?scope=' + first + '%2C' + second + '&conversation=c2fa254a-7b50-4bb5-83fd-50d46e9776d2#ask';

  async function checkCitation(url, filename, quote) {
    await page.goto(url);
    const citation = page.getByRole('region', { name: '回答', exact: true })
      .getByRole('link', { name: new RegExp(filename) });
    await expect(citation).toContainText('v1');
    await citation.click();
    const source = page.getByRole('region', { name: '引用原文' });
    await expect(source).toContainText('v1');
    await expect(source.locator('mark')).toHaveText(quote);
    await expect(source).toContainText('归档附录：旧版值班电话。');
  }

  async function checkBookmarks() {
    await checkCitation(ordinary, '升级前支付甲.md', '最多重试 3 次');
    await checkCitation(conflict, '升级前支付甲.md', '生产环境支付回调最多重试 3 次。');
    await checkCitation(conflict, '升级前支付乙.md', '生产环境支付回调最多重试 5 次。');
  }

  await checkBookmarks();
  await page.goto('/?manual=' + first);
  await appendVersion(page, page, '支付新规.md', '生产环境支付回调最多重试 5 次。');
  await expect(page.getByRole('region', { name: '版本历史' }).getByRole('listitem')
    .filter({ hasText: '支付新规.md' })).toContainText('可提问');
  await checkBookmarks();
});

async function uploadManual(page, name, text) {
  const rows = page.getByRole('listitem').filter({ has: page.getByRole('link', { name, exact: true }) });
  const count = await rows.count();
  await page.getByLabel('选择 Markdown 手册').setInputFiles(markdown(name, text));
  await page.getByRole('button', { name: '上传手册', exact: true }).click();
  await expect(rows).toHaveCount(count + 1);
  const row = rows.first();
  await expect(row).toContainText('可提问');
  return row.getByRole('link', { name, exact: true }).getAttribute('href');
}

function historyRows(page) {
  return page.getByRole('region', { name: '版本历史' }).getByRole('listitem');
}

test('同名文件创建独立手册，从列表行和详情追加的改名文件只进入目标手册', async ({ page }) => {
  const name = '同名回调手册.md';
  await page.goto('/');
  const target = await uploadManual(page, name, '首份手册的正文。');
  const other = await uploadManual(page, name, '另一份手册的正文。');
  const row = page.getByRole('listitem').filter({ has: page.locator('a[href="' + target + '"]') });
  await appendVersion(page, row, '改名修订.md', '第二版的正文。');
  await expect(row).toContainText('v2');
  await page.goto(target);
  await appendVersion(page, page, '新标题.markdown', '第三版的正文。');
  const versions = historyRows(page);
  await expect(versions.first()).toContainText('新标题.markdown');
  await expect(versions.first()).toContainText('可提问');
  await page.reload();
  await expect(versions).toHaveText([/v3.*新标题.markdown.*可提问/, /v2.*改名修订.md.*可提问/, /v1.*同名回调手册.md.*可提问/]);
  await page.goto(other);
  await expect(versions).toHaveText([/v1.*同名回调手册.md.*可提问/]);
});

async function checkAnswer(page, version, quote) {
  await page.getByRole('link', { name: '提问', exact: true }).click();
  await page.getByLabel('你的问题').fill('支付回调最多会重试多少次？');
  await page.getByRole('button', { name: '发送问题' }).click();
  const answer = page.getByRole('region', { name: '回答', exact: true });
  await expect(answer).toContainText(quote);
  await expect(page.getByRole('region', { name: '本轮查询范围' })).toContainText(version);
  const citation = answer.getByRole('link');
  await expect(citation).toContainText(version);
  await citation.click();
  await expect(page.locator('mark')).toHaveText(quote);
}

test('新版处理中刷新、失败后仍按首版作答，重试同一文件成功后切换版本', async ({ page }) => {
  await page.goto('/');
  const target = await uploadManual(page, '可恢复的支付手册.md', '支付回调最多重试 3 次。');
  await page.goto(target);
  await appendVersion(page, page, '回调政策更新.md', 'RETRY-FIXTURE SLOW 暂时中断。\n\n# 新位置\n\n支付回调最多重试 5 次。');
  const latest = historyRows(page).filter({ hasText: '回调政策更新.md' });
  await expect(latest).toContainText('处理中');
  await page.reload();
  await expect(latest).toContainText('处理中');
  await checkAnswer(page, 'v1', '最多重试 3 次');
  await expect(page.locator('#state')).toContainText('处理中');
  await page.goto(target);
  await expect(latest).toContainText('处理服务暂时不可用');
  await checkAnswer(page, 'v1', '最多重试 3 次');
  await page.goto(target);
  await latest.getByRole('button', { name: '重试' }).click();
  await expect(latest).toContainText('可提问');
  await expect(historyRows(page)).toHaveCount(2);
  await checkAnswer(page, 'v2', '最多重试 5 次');
  await expect(page.getByRole('region', { name: '引用原文' })).toContainText('# 新位置');
});

test('较早上传的版本最后就绪时继续使用较晚上传的可用版本', async ({ page }) => {
  await page.goto('/');
  const target = await uploadManual(page, '乱序支付手册.md', '支付回调最多重试 3 次。');
  await page.goto(target);
  await appendVersion(page, page, '中间版本.md', 'RETRY-FIXTURE 延迟恢复。\n\n支付回调最多重试 5 次。');
  const delayed = historyRows(page).filter({ hasText: '中间版本.md' });
  await expect(delayed).toContainText('处理服务暂时不可用');
  await appendVersion(page, page, '后续版本.md', '支付回调最多重试 7 次。');
  await expect(historyRows(page).filter({ hasText: '后续版本.md' })).toContainText('可提问');
  await delayed.getByRole('button', { name: '重试' }).click();
  await expect(delayed).toContainText('可提问');
  await page.reload();
  await checkAnswer(page, 'v3', '最多重试 7 次');
});

test('引用打开完整 Markdown 并保留缩进、空行和原文换行符', async ({ page }) => {
  const text = '# 回调说明\r\n\r\n\r\n    POST /callback\r\n\r\n  支付回调最多重试 3 次。  \r\n\r\n附录\r\n';
  await page.goto('/');
  const target = await uploadManual(page, '保留原文格式.md', text);
  await page.goto(target);
  await checkAnswer(page, 'v1', '最多重试 3 次');
  expect(await page.locator('#source-text').textContent()).toBe(text);
});

test('新版就绪后撤下旧版的检索结果，并忽略迟到的旧版响应', async ({ page }) => {
  await page.goto('/');
  const target = await uploadManual(page, '原文检索更新.md', '支付回调最多重试 3 次。');
  await page.goto(target + '#search');
  await page.getByLabel('检索正文').fill('支付回调');
  const search = page.getByRole('button', { name: '查找原文' });
  const results = page.getByRole('region', { name: '检索结果' });
  await search.click();
  await expect(results).toContainText('3 次');

  // Keep a second v1 result in flight until the version displayed by the workspace changes.
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let received;
  const captured = new Promise(resolve => { received = resolve; });
  await page.route('**/passages?*', async route => {
    const response = await route.fetch();
    received();
    await gate;
    await route.fulfill({ response });
  }, { times: 1 });
  await search.click();
  await captured;
  try {
    await appendVersion(page, page, '变更后的规则.md', '支付回调最多重试 5 次。');
    await expect(page.locator('#state')).toContainText('v2');
    await expect(page.locator('#state')).toContainText('可提问');
  } finally {
    release();
  }
  await expect(search).toBeEnabled();
  await expect(results).toBeEmpty();
  await search.click();
  await expect(results).toContainText('5 次');
  const otherTab = await page.context().newPage();
  await otherTab.goto(target + '#search');
  await expect(otherTab.locator('#state')).toContainText('v2');
  await appendVersion(page, page, '再修订.md', '支付回调最多重试 7 次。');
  await expect(page.locator('#state')).toContainText('v3');
  await expect(results).toBeEmpty();
  await otherTab.getByLabel('检索正文').fill('支付回调');
  await otherTab.getByRole('button', { name: '查找原文' }).click();
  await expect(otherTab.getByRole('region', { name: '检索结果' })).toContainText('7 次');
  await expect(otherTab.locator('#state')).toContainText('v3');
});
