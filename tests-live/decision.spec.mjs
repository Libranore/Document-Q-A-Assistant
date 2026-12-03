import {expect, test} from '@playwright/test';

test('真实模型在原会话更正生产范围并补查采纳理由', async ({request}) => {
  const project = '/api/projects/payment-replay';
  expect((await request.post(project + '/session', {data: {member:'reviewer', password:'live-replay-test'}})).ok()).toBe(true);
  const replay = await request.post(project + '/misquoted', {data:{}});
  const {id} = await replay.json();
  for (const [question, expected, source] of [
    ['刚才说的是沙箱，我想知道线上扣款失败究竟可以再试多少次？', /正式环境.*重试 3 次/, 'prod-spec'],
    ['当时为什么拍板选了这个上限？', /第四次重试未改善成功率/, 'prod-adoption'],
  ]) {
    const response = await request.post(project + '/questions', {data: {conversationId:id, question}, timeout:60000});
    expect(response.ok()).toBe(true);
    const turn = (await response.json()).turns.at(-1);
    expect(turn.answer, turn.run.stop).toMatch(expected);
    expect(turn.citations.map(c => c.id)).toContain(source);
  }
});
