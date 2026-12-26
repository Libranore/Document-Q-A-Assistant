import { fixturePolicy } from './model-policy.mjs'
import { expect, test } from '@playwright/test';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';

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
  // This legacy manual appears only in a conflict, whose citations live under sources.
  await page.goto('/?manual=' + second);
  await appendVersion(page, page, '乙修订.md', '生产环境支付回调最多重试 7 次。');
  await expect(historyRows(page).filter({ hasText: '乙修订.md' })).toContainText('最新可用版本');
  const old = historyRows(page).filter({ hasText: '升级前支付乙.md' });
  await old.getByRole('button', { name: '删除' }).click();
  await expect(page.getByRole('alert')).toContainText('无法删除');
  await old.getByRole('button', { name: '归档' }).click();
  await expect(old).toHaveCount(0);
  await page.reload();
  await expect(page.getByText('已归档版本', { exact: true })).toBeVisible();
  await expect(old).toHaveCount(0);
  await page.getByText('已归档版本', { exact: true }).click();
  await expect(old).toContainText('v1');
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
  await expect(delayed.getByRole('button', { name: '归档' })).toHaveCount(0);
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

test('删除未被引用的历史版本后刷新仍已移除', async ({ page }) => {
  await page.goto('/');
  const target = await uploadManual(page, '待整理支付手册.md', '支付回调最多重试 3 次。');
  await page.goto(target);
  await appendVersion(page, page, '新版政策.md', '支付回调最多重试 5 次。');
  await expect(historyRows(page).filter({ hasText: '新版政策.md' })).toContainText('最新可用版本');
  const oldVersion = historyRows(page).filter({ hasText: '待整理支付手册.md' });
  await expect(oldVersion.getByRole('button', { name: '删除' })).toBeVisible();
  await oldVersion.getByRole('button', { name: '删除' }).click();
  await expect(oldVersion).toHaveCount(0);
  await page.reload();
  await expect(historyRows(page)).toHaveText([/v2.*新版政策.md/]);
});

test('流式回答固定作答版本，生成结束后仅实际引用的旧版继续受保护', async ({ page, request }) => {
  test.setTimeout(60000);
  const payName = '分轮支付.md', extraName = '分轮备忘.md';
  const first = '支付回调最多重试 3 次。\n\n告警接收人为值班研发。\n\n附录：轮值交接。';
  await page.goto('/');
  const pay = await uploadManual(page, payName, first);
  const extra = await uploadManual(page, extraName, '只用于核对备忘。');
  for (const name of [payName, extraName]) await page.getByRole('checkbox', { name: '选择 ' + name }).check();
  await page.getByRole('button', { name: '询问所选手册' }).click();
  const manager = await page.context().newPage();
  await manager.goto(pay);
  await page.getByLabel('你的问题').fill('支付回调的重试次数和告警接收人？等待版本整理');
  await appendVersion(manager, manager, '分轮新政策.md', 'RETRY-FIXTURE SLOW 暂停索引。\n\n支付回调最多重试 5 次。');
  const update = historyRows(manager).filter({ hasText: '分轮新政策.md' });
  await expect(update).toContainText('处理中');
  const send = page.getByRole('button', { name: '发送问题' });
  const answer = page.getByRole('region', { name: '回答', exact: true });
  await send.click();
  try {
    await expect(answer.getByRole('link')).toHaveCount(1);
    await expect(answer).toContainText('最多重试 3 次');
    await expect(update).toContainText('处理服务暂时不可用');
    await update.getByRole('button', { name: '重试' }).click();
    await expect(update).toContainText('最新可用版本');
    await page.bringToFront();
    await page.reload();
    await expect(send).toBeDisabled();
    await expect(page.getByRole('region', { name: '本轮查询范围' })).toContainText(payName + ' · v1');
    await answer.getByRole('link').click();
    await expect(page.locator('mark')).toHaveText('最多重试 3 次');
    await page.getByRole('link', { name: '返回提问' }).click();

    await manager.goto(extra);
    await appendVersion(manager, manager, '备忘修订.md', '附加说明。');
    await expect(historyRows(manager).filter({ hasText: '备忘修订.md' })).toContainText('最新可用版本');
    await historyRows(manager).filter({ hasText: extraName }).getByRole('button', { name: '删除' }).click();
    await expect(manager.getByRole('alert')).toContainText('无法删除');
  } finally {
    await request.post('http://127.0.0.1:18082/release-version-answer');
  }
  await expect(send).toBeEnabled();
  await expect(answer.getByRole('link')).toHaveText([/分轮支付.md.*v1/, /分轮支付.md.*v1/]);
  await answer.getByRole('link').last().click();
  await expect(page.locator('mark')).toHaveText('告警接收人为值班研发。');
  await page.getByRole('link', { name: '返回提问' }).click();
  const unused = historyRows(manager).filter({ hasText: extraName });
  await unused.getByRole('button', { name: '删除' }).click();
  await expect(unused).toHaveCount(0);
  await manager.goto(pay);
  const cited = historyRows(manager).filter({ hasText: payName });
  await cited.getByRole('button', { name: '删除' }).click();
  await expect(manager.getByRole('alert')).toContainText('无法删除');
  await cited.getByRole('button', { name: '归档' }).click();
  await expect(cited).toHaveCount(0);
  await page.getByLabel('你的问题').fill('现在支付回调最多重试几次？');
  await send.click();
  await expect(answer.getByRole('link')).toContainText('v2');
  await page.reload();
  await answer.getByRole('link').click();
  await expect(page.locator('mark')).toHaveText('最多重试 5 次');
  await page.getByRole('link', { name: '返回提问' }).click();
  await page.getByRole('region', { name: '历史问答' }).getByRole('link').first().click();
  await expect(page.locator('mark')).toHaveText('最多重试 3 次');
  await expect(page.locator('#source-text')).toHaveText(first);
});

test('工作区重启后，按作答版本恢复各轮普通引用与冲突双方', async ({ browser }, testInfo) => {
  test.setTimeout(75000);
  const baseURL = 'http://127.0.0.1:18083';
  const dir = testInfo.outputPath('workspace');
  await mkdir(dir, { recursive: true });
  const jar = resolve(process.env.MANUAL_TEST_JAR || 'target/manual-workspace-0.1.0.jar');
  // Run the JVM itself so stopping it also works when PATH contains a Windows launcher.
  const settings = spawnSync('java', ['-XshowSettings:properties', '-version'], { encoding: 'utf8' });
  const javaHome = settings.stderr.match(/^\s*java\.home = (.+)$/m)[1].trim();
  const java = resolve(javaHome, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
  const context = await browser.newContext({ baseURL });
  const page = await context.newPage();
  let app;
  async function start() {
    expect(await context.request.get('/api/manuals').catch(() => null)).toBeNull();
    app = spawn(java, ['-jar', jar], { cwd: dir, stdio: 'ignore', windowsHide: true, env: {
      ...process.env, SERVER_PORT: '18083', SPRING_DATASOURCE_URL: 'jdbc:h2:file:./data/manuals;WRITE_DELAY=0',
      DELIVERY_REDIS_URL:'redis://127.0.0.1:18174/0', DELIVERY_MODEL_LIMIT:'1000', ...fixturePolicy, MANUAL_MODEL_URL: 'http://127.0.0.1:18082/v1/chat/completions',
      MANUAL_MODEL_NAME: 'test-model', MANUAL_MODEL_KEY: 'test-only',
    } });
    await expect.poll(async () => {
      const response = await context.request.get('/api/manuals').catch(() => null);
      return response?.status();
    }, { timeout: 20000 }).toBe(200);
  }
  async function stop() {
    if (app && app.exitCode === null && app.signalCode === null) {
      const closed = once(app, 'exit');
      app.kill();
      await closed;
    }
  }
  const pay = '重启支付.md', second = '重启发布.md';
  try {
    await start();
    await page.goto('/');
    const target = await uploadManual(page, pay, '生产环境支付回调最多重试 3 次。');
    await uploadManual(page, second, '生产环境支付回调最多重试 3 次。\n\n订单更新时间为支付成功后 2 分钟。');
    await page.goto(target);
    await checkAnswer(page, 'v1', '最多重试 3 次');
    const ordinary = page.url().split('#')[0] + '#ask';
    await page.goto(target);
    await appendVersion(page, page, '支付新规.md', '生产环境支付回调最多重试 5 次。');
    await expect(historyRows(page).filter({ hasText: '支付新规.md' })).toContainText('最新可用版本');
    await historyRows(page).filter({ hasText: pay }).getByRole('button', { name: '归档' }).click();
    await expect(historyRows(page).filter({ hasText: pay })).toHaveCount(0);
    await checkAnswer(page, 'v2', '最多重试 5 次');
    const updated = page.url().split('#')[0] + '#ask';
    await page.goto('/');
    await page.getByLabel('选择 Markdown 手册').setInputFiles(markdown('尚无正文.md', ''));
    await page.getByRole('button', { name: '上传手册', exact: true }).click();
    await page.getByRole('button', { name: '问全部文档' }).click();
    await page.getByLabel('你的问题').fill('生产环境支付回调实际生效的重试次数是多少？');
    await page.getByRole('button', { name: '发送问题' }).click();
    const answer = page.getByRole('region', { name: '回答', exact: true });
    await expect(answer).toContainText('来源存在冲突');
    const scope = page.getByRole('region', { name: '本轮查询范围' });
    await expect(scope).toContainText(pay + ' · v2');
    await expect(scope).toContainText(second + ' · v1');
    await expect(scope).not.toContainText('尚无正文.md');
    const conflict = page.url();
    await stop();
    await start();
    for (const [url, filename, version, quote] of [
      [ordinary, pay, 'v1', '最多重试 3 次'],
      [updated, pay, 'v2', '最多重试 5 次'],
      [conflict, pay, 'v2', '生产环境支付回调最多重试 5 次。'],
      [conflict, second, 'v1', '生产环境支付回调最多重试 3 次。'],
    ]) {
      await page.goto(url);
      const citation = answer.getByRole('link', { name: new RegExp(filename) });
      await expect(citation).toContainText(version);
      await citation.click();
      await expect(page.locator('mark')).toHaveText(quote);
    }
  } finally {
    await stop();
    await context.close();
  }
});

test('浏览默认读最新版本，多版对照保留各自段落位置且不改变作答版本', async ({ page }) => {
  await page.goto('/');
  const name = '多版核对.md';
  const target = await uploadManual(page, name, '生产环境支付回调最多重试 3 次。');
  await page.goto(target);
  await checkAnswer(page, 'v1', '最多重试 3 次');
  const oldCitation = page.url();
  await page.goto(target);
  for (const [version, count] of [[2, 5], [3, 7]]) {
    await appendVersion(page, page, '修订' + version + '.md', '# 修订' + version + '\n\n生产环境支付回调最多重试 ' + count + ' 次。');
    await expect(historyRows(page).first()).toContainText('修订' + version + '.md');
    await expect(historyRows(page).first()).toContainText('最新可用版本');
  }
  await page.goto(oldCitation);
  await expect(page.locator('mark')).toHaveText('最多重试 3 次');
  await page.getByRole('link', { name: '对照原文' }).click();
  const reader = page.getByRole('region', { name: '版本对照' });
  await expect(reader).toContainText('作答版本 v1');
  await expect(reader.getByRole('checkbox', { name: /v3/ })).toBeChecked();
  await expect(reader.locator('pre')).toContainText('最多重试 7 次');
  for (const version of [1, 2]) await reader.getByRole('checkbox', { name: new RegExp('v' + version) }).check();
  await reader.getByRole('checkbox', { name: /v3/ }).uncheck();
  for (const [version, count, position] of [[1, 3, 1], [2, 5, 2]]) {
    await reader.getByRole('button', { name: '3', exact: true }).hover();
    const preview = reader.getByRole('region', { name: '差异出处' });
    const source = preview.getByRole('link', { name: new RegExp(name + '.*v' + version) });
    await expect(source).toContainText('第 ' + position + ' 段');
    await expect(source).toContainText('生产环境支付回调最多重试 ' + count + ' 次。');
    await source.click();
    await expect(page.locator('mark')).toHaveText(String(count));
    await page.getByRole('link', { name: '返回版本对照' }).click();
  }
  await checkAnswer(page, 'v3', '最多重试 7 次');
});

test('章节调序后同段的两项改动分别定位到各自适用条件', async ({ page }) => {
  const file = '环境规则.md';
  const section = (name, retries, wait) => '# ' + name + '\n\n先记录回调日志。\n\n重试 ' + retries + ' 次，等待 ' + wait + ' 秒。';
  await page.goto('/');
  const first = section('生产', 3, 10) + '\n\n' + section('测试', 30, 20);
  const target = await uploadManual(page, file, first);
  await page.goto(target);
  await appendVersion(page, page, '修订.md', section('测试', 3, 10) + '\n\n' + section('生产', 30, 20));
  await expect(historyRows(page).first()).toContainText('修订.md');
  await expect(historyRows(page).first()).toContainText('最新可用版本');
  await page.getByRole('link', { name: '对照原文' }).click();
  await page.getByRole('checkbox', { name: /v1/ }).check();
  const old = page.getByRole('region', { name: '版本对照' }).locator('section').filter({ has: page.getByRole('heading', { name: /环境规则.md · v1/ }) });
  for (const [before, after] of [['3','30'], ['10','20']]) {
    await old.getByRole('button', { name: before, exact: true }).first().hover();
    const entry = old.getByRole('region', { name: '差异出处' }).getByRole('link', { name: /v2/ });
    await expect(entry).toContainText('生产');
    await expect(entry).toContainText('第 6 段');
    await entry.click();
    await expect(page.locator('mark')).toHaveText(after);
    await page.getByRole('link', { name: '返回版本对照' }).click();
  }
});

test('同一环境的规则互换后可逐版核对', async ({ page }) => {
  const rules = (prod, sandbox) => '# Production\n\n' + prod + ' the request.\n\n# Sandbox\n\n' + sandbox + ' the request.';
  await page.goto('/');
  const movedRule = 'Record the decision.';
  const target = await uploadManual(page, '规则互换.md', rules('Reject', 'Allow') + '\n\n# Europe\n\n' + movedRule + '\n\n# Asia');
  await page.goto(target);
  await appendVersion(page, page, '修订规则.md', rules('Allow', 'Reject') + '\n\n# Europe\n\n# Asia\n\n' + movedRule);
  await expect(historyRows(page).filter({ hasText: '修订规则.md' })).toContainText('最新可用版本');
  await page.getByRole('link', { name: '对照原文' }).click();
  const reader = page.getByRole('region', { name: '版本对照' });
  await reader.getByRole('checkbox', { name: /v1/ }).check();
  const old = reader.locator('section').filter({ has: page.getByRole('heading', { name: /规则互换.md · v1/ }) });
  for (const [before, after, environment] of [['Reject', 'Allow', 'Production'], ['Allow', 'Reject', 'Sandbox']]) {
    await old.getByRole('button', { name: before, exact: true }).hover({ timeout: 5000 });
    const entry = old.getByRole('region', { name: '差异出处' }).getByRole('link', { name: /v2/ });
    await expect(entry).toContainText(environment);
    await entry.click();
    await expect(page.locator('mark')).toHaveText(after);
    await page.getByRole('link', { name: '返回版本对照' }).click();
  }
  await old.getByRole('button', { name: movedRule, exact: true }).hover();
  const move = old.getByRole('region', { name: '差异出处' });
  await expect(move.getByRole('link', { name: /v1/ })).toContainText('Europe');
  await expect(move.getByRole('link', { name: /v2/ })).toContainText('Asia');
});

test('子章节预览保留父章节条件并排除兄弟章节', async ({ page }) => {
  const rule = count => '# 支付\n\n仅适用于 HTTP 503。\n\n## 库存\n\n先释放库存。\n\n## 回调\n\n仅在超时时执行。\n\n### 重试\n\n重试 ' + count + ' 次。';
  await page.goto('/');
  const target = await uploadManual(page, '嵌套条件.md', rule(3));
  await page.goto(target);
  await appendVersion(page, page, '修订条件.md', rule(5));
  await expect(historyRows(page).filter({ hasText: '修订条件.md' })).toContainText('最新可用版本');
  await page.getByRole('link', { name: '对照原文' }).click();
  const reader = page.getByRole('region', { name: '版本对照' });
  await reader.getByRole('checkbox', { name: /v1/ }).check();
  await reader.getByRole('button', { name: '3', exact: true }).hover();
  const preview = reader.getByRole('region', { name: '差异出处' });
  for (const [version, count] of [[1, 3], [2, 5]]) {
    const entry = preview.getByRole('link', { name: new RegExp('v' + version) });
    await expect(entry).toContainText('仅适用于 HTTP 503');
    await expect(entry).toContainText('仅在超时时执行');
    await expect(entry).toContainText('重试 ' + count + ' 次');
    await expect(entry).not.toContainText('释放库存');
  }
});

test('对照中新版就绪后更新默认阅读并保留显式选择', async ({ page }) => {
  await page.goto('/');
  const target = await uploadManual(page, '就绪切换.md', '首版原文');
  await page.goto(target);
  await page.getByRole('link', { name: '对照原文' }).click();
  const reader = page.getByRole('region', { name: '版本对照' });
  await expect(reader.locator('pre')).toHaveText('首版原文');
  await appendVersion(page, page, '第二版.md', '第二版原文');
  await expect(reader.getByRole('checkbox', { name: /v2.*最新可用版本/ })).toBeChecked();
  await expect(reader.locator('pre')).toHaveText('第二版原文');
  await reader.getByRole('checkbox', { name: /v1/ }).check();
  await reader.getByRole('checkbox', { name: /v2/ }).uncheck();
  const editor = await page.context().newPage();
  await editor.goto(target);
  await appendVersion(editor, editor, '第三版.md', '第三版原文');
  const latest = reader.getByRole('checkbox', { name: /v3.*最新可用版本/ });
  await expect(latest).toBeVisible();
  await expect(latest).not.toBeChecked();
  await expect(reader.getByRole('checkbox', { name: /v1/ })).toBeChecked();
  await expect(reader.locator('pre')).toHaveText('首版原文');
});
