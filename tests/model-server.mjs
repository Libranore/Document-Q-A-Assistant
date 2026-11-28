import { createServer } from 'node:http';

createServer(async (request, response) => {
  if (request.url === '/health') return response.end('OK');
  let body = '';
  for await (const chunk of request) body += chunk;
  const payload = JSON.parse(body);
  const input = JSON.parse(payload.messages.find(m => m.role === 'user').content);
  const evidence = input.passages.find(p => p.text.includes('最多重试 3 次'));
  if (request.url !== '/v1/chat/completions' || request.headers.authorization !== 'Bearer test-only'
      || payload.model !== 'test-model' || !input.question.includes('支付回调')) {
    response.writeHead(400).end();
    return;
  }
  const quote = input.question.includes('错误引用') ? '最多重试 99 次' : '最多重试 3 次';
  const items = [evidence
    ? { item: '重试次数', manualId: evidence.manualId, position: evidence.position, offset: evidence.offset, quote }
    : { item: '重试次数', position: null, quote: '' }];
  if (input.question.includes('重试间隔')) items.push({ item: '重试间隔', position: null, quote: '' });
  for (const [label, quote] of [
    ['订单更新时间', '订单更新时间为支付成功后 2 分钟。'],
    ['库存释放条件', '库存释放条件为订单取消。'],
    ['告警接收人', '告警接收人为值班研发。'],
  ]) {
    if (!input.question.includes(label)) continue;
    const source = input.passages.find(p => p.text.includes(quote));
    items.push(source ? {item:label, manualId:source.manualId, position:source.position, offset:source.offset, quote}
      : {item:label, position:null, quote:''});
  }
  const content = JSON.stringify({ items });
  response.writeHead(200, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({ choices: [{ message: { content } }] }));
}).listen(18082, '127.0.0.1');
