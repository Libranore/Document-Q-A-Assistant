import {test, expect} from '@playwright/test';

async function upload(page, name, text) {
  await page.goto('/');
  await page.locator('#file').setInputFiles({name, mimeType: 'text/markdown', buffer: Buffer.from(text)});
  await page.getByRole('button', {name: '上传手册'}).click();
  return page.getByRole('listitem').filter({hasText: name});
}

async function ask(page, question) {
  await page.getByLabel('你的问题').fill(question);
  await page.getByRole('button', {name: '发送问题'}).click();
}

test('只有标题及跨段 HTML 注释的手册提示更换文件', async ({page}) => {
  const row = await upload(page, '注释.md', '# 接入说明\n\n<!-- 待补\n\n充正文 -->');
  await expect(row).toContainText('正文为空');
  await expect(row.getByText('提问', {exact: true})).toHaveCount(0);
});

test('漏答清单中的事项时保留待确认项', async ({page}) => {
  const row = await upload(page, '复合.md', '支付回调最多重试 3 次。');
  await row.getByText('提问', {exact:true}).click();
  await ask(page, '支付回调重试次数、重试间隔和告警接收人？漏答');
  await expect(page.locator('#answer a')).toHaveCount(1);
  await expect(page.getByRole('region', {name:'本次未找到原文依据'}).getByRole('listitem'))
    .toHaveText(['重试间隔（模型未核对）','告警接收人（模型未核对）']);
});

test('回答中刷新仍收到后续引用并保存完成状态', async ({page}) => {
  const row = await upload(page, '刷新多项.md', '支付回调最多重试 3 次。\n\n订单更新时间为支付成功后 2 分钟。\n\n库存释放条件为订单取消。\n\n告警接收人为值班研发。');
  await row.getByText('提问', {exact:true}).click();
  await ask(page, '支付回调重试次数、订单更新时间、库存释放条件和告警接收人？多项刷新');
  await expect(page.locator('#answer a')).toHaveCount(1);
  await page.reload();
  await expect(page.locator('#answer a')).toHaveCount(4, {timeout:15000});
  await expect(page.getByRole('button', {name:'发送问题'})).toBeEnabled();
  const id = new URL(page.url()).searchParams.get('conversation');
  const turns = await (await page.request.get('/api/conversations/' + id)).json();
  expect(turns[0].status).toBe('COMPLETE');
});

test('同一片段内重复的短引文不能定位到错误业务行', async ({page}) => {
  const row = await upload(page, '相同引文.md', '库存同步最多重试 3 次。\n支付回调最多重试 3 次。');
  await row.getByText('提问', {exact:true}).click();
  await ask(page, '支付回调最多会重试多少次？');
  await expect(page.locator('#answer')).toContainText('查找未完成');
  await expect(page.locator('#answer a')).toHaveCount(0);
});

test('下划线标题可把支付回调问题定位到下一段正文', async ({page}) => {
  const row = await upload(page, '下划线标题.md', '支付回调\n--------\n\n失败后最多重试 3 次。\n\n库存同步\n--------\n\n失败后最多重试 5 次。');
  await row.getByText('提问', {exact:true}).click();
  await ask(page, '支付回调次数？');
  await page.locator('#answer a').click();
  await expect(page.locator('mark')).toHaveText('最多重试 3 次');
  await expect(page.locator('.source-passage')).toHaveText('失败后最多重试 3 次。');
});

test('追问间隔优先检索间隔段落', async ({page}) => {
  const counts = Array.from({length: 6}, (_, i) => '支付回调错误 ' + i + ' 最多重试 3 次。');
  const row = await upload(page, '多段追问.md', [...counts, '支付回调每次重试间隔 30 秒。', '库存同步间隔 5 分钟。'].join('\n\n'));
  await row.getByText('提问', {exact:true}).click();
  await ask(page, '支付回调最多重试多少次？');
  await expect(page.locator('#answer')).toContainText('3 次');
  await ask(page, '那每次隔多久？');
  await page.locator('#answer a').click();
  await expect(page.locator('mark')).toHaveText('支付回调每次重试间隔 30 秒。');
});

test('管理状态轮询保留正在阅读的原文', async ({page}) => {
  const id = '12345678-1234-1234-1234-123456789abc';
  const ready = {id, filename:'引用.md', status:'READY', versions:[{number:1, status:'READY'}]};
  let polls = 0;
  let opens = 0;
  await page.route('**/api/manuals', route => {
    polls++;
    return route.fulfill({json:[ready, {id:'other', filename:'导入.md', status:'PROCESSING', versions:[{number:1, status:'PROCESSING'}]}]});
  });
  await page.route('**/api/manuals/' + id, route => route.fulfill({json:ready}));
  await page.route('**/versions/1/source/0', route => {
    opens++;
    return route.fulfill({json:{text:'测试原文', passageStart:0, passageEnd:4}});
  });
  await page.goto('/?scope=all#source-' + id + '-0-0-2');
  await expect(page.locator('mark')).toHaveText('测试');
  await expect(page.locator('.source-passage')).toHaveText('测试原文');
  await expect.poll(() => polls).toBeGreaterThan(3);
  expect(opens).toBe(1);
});
