import {test, expect} from '@playwright/test';

const project = '/api/projects/payment-replay';
const question = '正式环境支付失败后最多重试几次？';
const password = {reviewer: 'full-replay-test', sandbox: 'limited-replay-test'};

async function login(client, member) {
  const response = await client.post(project + '/session', {data: {member, password: password[member]}});
  expect(response.status()).toBe(200);
}

async function ask(client, data) {
  const response = await client.post(project + '/questions', {data});
  expect(response.status(), await response.text()).toBe(200);
  return response.json();
}

test('项目 API 返回正式环境已获批的版本、原文和对应批准记录', async ({request}) => {
  await login(request, 'reviewer');
  const {turns} = await ask(request, {question});
  const turn = turns.at(-1);
  expect(turn.answer).toMatch(/已获批.*3 次/);
  expect(turn.answer).not.toContain('5 次');
  for (const kind of ['spec', 'approval']) {
    const citation = turn.citations.find(source => source.kind === kind);
    const source = await (await request.get(citation.href)).json();
    expect(source.version).toBe('pay-prod-v3');
    expect(source.text).toContain(kind === 'spec' ? '最多重试 3 次' : '批准');
  }
  expect(turn.run.stop).toBe('verified');
  expect(turn.run.used).toBeGreaterThan(0);
  expect(turn.run.used).toBeLessThanOrEqual(turn.run.budget);
});

test('网页成员可以在同一会话移除审批证据，并点开版本化原文', async ({page}) => {
  await page.goto('/');
  await page.getByRole('link', {name: '项目决定查证'}).click();
  await webLogin(page, 'reviewer');
  await webAsk(page, question);
  let turn = page.getByRole('article').last();
  await expect(turn).toContainText(/已获批.*3 次/);
  const opened = page.waitForEvent('popup');
  await turn.getByRole('link', {name:'Spec 原文'}).click();
  const source = await opened;
  await expect(source.getByRole('main')).toContainText('pay-prod-v3');
  await expect(source.getByRole('main')).toContainText('正式环境支付失败后最多重试 3 次');
  const approved = page.waitForEvent('popup');
  await turn.getByRole('link', {name:'批准记录 · 林宁'}).click();
  const approval = await approved;
  await expect(approval.getByRole('main')).toContainText('pay-prod-v3');
  await expect(approval.getByRole('main')).toContainText('林宁批准该版本');
  await page.getByLabel('证据快照').selectOption('partial');
  await webAsk(page, question);
  await expect(page.getByRole('article').last()).toContainText('已有 1 人批准，还差 1 人');
  await page.getByLabel('证据快照').selectOption('proposal');
  await webAsk(page, question);
  turn = page.getByRole('article').last();
  await expect(turn).toContainText('能查到提议，无法确认已获批');
  await expect(turn.getByRole('link', {name:/批准记录/})).toHaveCount(0);
});

for (const entry of ['API', '网页']) {
  for (const scenario of [
    {snapshot: 'approved', reason: '第四次重试未改善成功率', kind: '采纳理由 · 决策票据'},
    {snapshot: 'discussion', reason: '最终采纳原因未明确', kind: '评审讨论'},
  ]) {
    test(entry + ' 连续追问次数及理由 · ' + scenario.snapshot, async ({request, page}) => {
      const first = '定了几次？';
      const followup = '为什么定为 3 次？';
      if (entry === 'API') {
        await login(request, 'reviewer');
        const conversation = await ask(request, {question: first, snapshot: scenario.snapshot});
        expect(conversation.turns[0].answer).toMatch(/正式环境.*重试 3 次/);
        const {turns} = await ask(request, {conversationId: conversation.id, question: followup});
        expect(turns).toHaveLength(2);
        expect(turns[1].answer).toContain(scenario.reason);
        const citation = turns[1].citations.find(c => c.title === scenario.kind);
        const source = await (await request.get(citation.href)).json();
        expect(source.version).toBe('pay-prod-v3');
        if (scenario.snapshot === 'discussion') expect(turns[1].run.stop).toBe('reason-unconfirmed');
      } else {
        await page.goto('/delivery.html');
        await webLogin(page, 'reviewer');
        await page.getByLabel('证据快照').selectOption(scenario.snapshot);
        await webAsk(page, first);
        await expect(page.getByRole('article').last()).toContainText('重试 3 次');
        await webAsk(page, followup);
        await page.reload();
        const last = page.getByRole('article').last();
        await expect(last).toContainText(scenario.reason);
        await expect(last.getByRole('link', {name:scenario.kind})).toBeVisible();
      }
    });
  }
  for (const member of ['reviewer', 'sandbox']) {
    test(entry + ' 在原对话纠正误引沙箱并重开 · ' + member, async ({request, page}) => {
      const correction = '我问的是正式环境';
      const expected = member === 'reviewer' ? '正式环境支付失败后最多重试 3 次' : '无法确认正式环境获批的重试次数';
      if (entry === 'API') {
        await login(request, member);
        const seed = await request.post(project + '/misquoted', {data:{}});
        const {id} = await seed.json();
        await ask(request, {conversationId:id, question:correction});
        const {turns} = await (await request.get(project + '/conversations/' + id)).json();
        expect(turns[0].answer).toContain('沙箱支付失败后最多重试 5 次');
        expect(turns[1].answer).toContain('上一条回答适用于沙箱');
        expect(turns[1].answer).toContain(expected);
        if (member === 'sandbox') {
          expect(turns[1].citations).toEqual([]);
          expect(JSON.stringify(turns[1])).not.toMatch(/3 次|prod-spec|pay-prod-v3/);
          const repeated = await ask(request, {conversationId:id, question: '那定了几次？'});
          expect(repeated.turns.at(-1).answer).toContain(expected);
        } else {
          expect(turns[1].citations.find(c => c.kind === 'spec').id).toBe('prod-spec');
        }
      } else {
        await page.goto('/delivery.html');
        await webLogin(page, member);
        await page.getByRole('button', {name:'打开误引沙箱的示例对话'}).click();
        await expect(page.getByRole('article')).toContainText('重试 5 次');
        await webAsk(page, correction);
        await page.reload();
        const cards = page.getByRole('article');
        await expect(cards).toHaveCount(2);
        await expect(cards.first()).toContainText('沙箱支付失败后最多重试 5 次');
        await expect(cards.last()).toContainText('上一条回答适用于沙箱');
        await expect(cards.last()).toContainText(expected);
        await expect(cards.last().getByRole('link', {name:'Spec 原文'})).toHaveCount(member === 'reviewer' ? 1 : 0);
        if (member === 'sandbox') {
          await webAsk(page, '那定了几次？');
          await page.reload();
          await expect(cards.last()).toContainText(expected);
          await expect(cards.last().getByRole('link')).toHaveCount(0);
        }
      }
    });
  }
}

test('个人批准仍缺一人，沙箱成员不能直接读取正式原文、批准或他人的会话', async ({request, playwright, baseURL}) => {
  await login(request, 'reviewer');
  const {id, turns} = await ask(request, {question, snapshot:'partial'});
  const turn = turns[0];
  expect(turn.answer).toContain('已有 1 人批准，还差 1 人');
  expect(turn.citations.filter(c => c.kind === 'approval')).toHaveLength(1);
  const other = await playwright.request.newContext({baseURL});
  try {
    expect((await other.get(project + '/evidence/prod-spec')).status()).toBe(401);
    await login(other, 'sandbox');
    for (const citation of turn.citations)
      expect((await other.get(citation.href)).status()).toBe(404);
    expect((await other.get(project + '/conversations/' + id)).status()).toBe(404);
    expect((await other.post(project + '/questions', {data:{question, conversationId:id}})).status()).toBe(404);
    const own = await ask(other, {question});
    expect(own.turns[0].answer).toContain('无法确认正式环境获批的重试次数');
  } finally { await other.dispose(); }
});

test('移除批准依据后仍能区分采纳票据与正式批准', async ({request}) => {
  await login(request, 'reviewer');
  const first = await ask(request, {question, snapshot:'proposal'});
  const followup = await ask(request, {conversationId:first.id, question:'为什么选这个次数？'});
  const turn = followup.turns.at(-1);
  expect(turn.answer).toContain('能查到提议，无法确认已获批');
  expect(turn.answer).toContain('第四次重试未改善成功率');
  expect(turn.answer).not.toContain('最终采纳原因未明确');
  expect(turn.run.stop).toBe('insufficient');
});

test('模型中断后继续追问沿用最近可见的沙箱决定', async ({request}) => {
  await login(request, 'reviewer');
  const first = await ask(request, {question: '沙箱支付失败后最多重试几次？'});
  const interrupted = await ask(request, {conversationId: first.id, question: '为什么？（模拟模型中断）'});
  expect(interrupted.turns.at(-1).run.stop).toBe('model-unavailable');
  const resumed = await ask(request, {conversationId: first.id, question: '为什么？'});
  expect(resumed.turns.at(-1).scope).toBe('沙箱');
  expect(resumed.turns.at(-1).answer).toContain('重试 5 次');
});

test('模型未返回时记录模型超时并保留原会话', async ({request}) => {
  test.setTimeout(60000);
  await login(request, 'reviewer');
  const {id, turns} = await ask(request, {question: '定了几次？（模拟模型超时）'});
  expect(turns[0].run.stop).toBe('model-timeout');
  const history = await (await request.get(project + '/conversations/' + id)).json();
  expect(history.turns[0].run.id).toBe(turns[0].run.id);
});

async function webLogin(page, member) {
  await page.getByLabel('成员账号').selectOption(member);
  await page.getByLabel('密码').fill(password[member]);
  await page.getByRole('button', {name:'进入项目'}).click();
  await expect(page.getByLabel('你的问题')).toBeVisible();
}

async function webAsk(page, value) {
  const turns = page.getByRole('article');
  const count = await turns.count();
  await page.getByLabel('你的问题').fill(value);
  await page.getByRole('button', {name:'发送问题'}).click();
  await expect(turns).toHaveCount(count + 1, {timeout: 20000});
}
