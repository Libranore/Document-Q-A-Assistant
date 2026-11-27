import { createServer } from 'node:http';

createServer(async (request, response) => {
  if (request.url === '/health') return response.end('OK');
  let body = '';
  for await (const chunk of request) body += chunk;
  const payload = JSON.parse(body);
  const input = JSON.parse(payload.messages.find(m => m.role === 'user').content);
  const evidence = input.passages.find(p => p.text.includes('最多重试 3 次'));
  if (request.url !== '/v1/chat/completions' || request.headers.authorization !== 'Bearer test-only'
      || payload.model !== 'test-model' || !input.question.includes('支付回调') || !evidence
      || input.passages.some(p => p.text.includes('最多重试 9 次'))) {
    response.writeHead(400).end();
    return;
  }
  const quote = input.question.includes('错误引用') ? '最多重试 99 次' : '最多重试 3 次';
  const content = JSON.stringify({ position: evidence.position, offset: evidence.offset, quote });
  response.writeHead(200, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({ choices: [{ message: { content } }] }));
}).listen(18082, '127.0.0.1');
