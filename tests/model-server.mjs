import { createServer } from 'node:http';

let selectedCalls = 0
const retryDelivery=new Set();
const historyOutages = new Set();
const heldQuestions = new Map();
const trackedQuestions = new Map();
let releaseVersionAnswer;
createServer(async (request, response) => {
  if (request.url === '/selection-count') return response.end(String(selectedCalls))
  if (request.url === '/health') return response.end('OK');
  if (request.method==='PUT' && request.url.startsWith('/retry-delivery/')) {
    retryDelivery.add(decodeURIComponent(request.url.slice('/retry-delivery/'.length)));
    return response.end();
  }
  if (request.method === 'POST' && request.url === '/release-version-answer') {
    releaseVersionAnswer?.();
    return response.end();
  }
  let body = '';
  for await (const chunk of request) body += chunk;
  const payload = JSON.parse(body);
  if (body.includes('限定范围验收')) selectedCalls++
  if (request.url === '/manual-call-count') {
    if (request.method === 'PUT') trackedQuestions.set(payload.question, 0);
    const calls = trackedQuestions.get(payload.question);
    if (request.method === 'DELETE') trackedQuestions.delete(payload.question);
    return response.end(JSON.stringify({calls}));
  }
  if (request.url === '/hold-history') {
    if(request.method==='PUT') heldQuestions.set(payload.question,[]);
    else {
      for(const release of heldQuestions.get(payload.question) || []) release();
      heldQuestions.delete(payload.question);
    }
    return response.end();
  }
  if (request.url === '/history-outage') {
    if (request.method === 'PUT') historyOutages.add(payload.question);
    else historyOutages.delete(payload.question);
    return response.end();
  }
  const input = JSON.parse(payload.messages.find(m => m.role === 'user').content);
  if (trackedQuestions.has(input.question)) trackedQuestions.set(input.question, trackedQuestions.get(input.question) + 1);
  if(input.task==='delivery-impact') {
    const affected=Object.fromEntries(Object.keys(input.previous).map(s=>[s,'affected']));
    return response.end(JSON.stringify({choices:[{message:{content:JSON.stringify(affected)}}]}));
  }
  if(input.task==='delivery-implementation') {
    if(retryDelivery.delete(input.requirements[0]) && request.headers['x-delivery-run']) return response.writeHead(503).end();
    const findings=Object.fromEntries(input.requirements.map(s=>[s,s.startsWith('写入')?{status:'无法确定'}:s.startsWith('退款')?{status:'缺口',path:'payments/Retry.java',quote:'return refunds < 4;'}:{status:'符合',path:'payments/Retry.java',quote:'return retries < 5;'}]));
    return response.end(JSON.stringify({usage:{total_tokens:37},choices:[{message:{content:JSON.stringify(findings)}}]}));
  }
  if (input.task === 'project-history') {
    if(heldQuestions.has(input.question)) await new Promise(resolve=>heldQuestions.get(input.question).push(resolve));
    if (historyOutages.has(input.question)) return response.writeHead(503).end();
    const plan={topic:input.question==='核对工具参数上限的普通问题'?'越界'.repeat(260):input.question,scope:/沙箱/.test(input.question)?'沙箱':/正式|生产/.test(input.question)?'正式环境':'',
      intent:/最新代码|新增代码|最新提交/.test(input.question)?'code':'decision'};
    response.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify({choices:[{message:{content:JSON.stringify(plan)}}]}));
    return;
  }
  if (input.task === 'decision-plan') {
    if (input.question.includes('模拟模型中断')) { response.writeHead(503).end(); return; }
    // Keep the socket open until the client's model-read timeout.
    if (input.question.includes('模拟模型超时')) return;
    const scope = /沙箱/.test(input.question) ? '沙箱' : /正式|生产/.test(input.question) ? '正式环境' : input.previousScope || '正式环境';
    const intent = /为什么|理由/.test(input.question) ? 'reason' : 'decision';
    const content = JSON.stringify({topic: '支付失败重试次数', scope, intent});
    response.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({choices: [{message: {content}}]}));
    return;
  }
  const retryLimit = /最多重试 [357] 次/;
  const evidence = input.passages.find(p => p.text.includes('最多重试 3 次'))
    ?? input.passages.find(p => retryLimit.test(p.text));
  if (request.url !== '/v1/chat/completions' || request.headers.authorization !== 'Bearer test-only'
      || payload.model !== 'test-model' || !input.question.includes('支付回调') && !(input.question.includes('那每次隔多久') && input.history?.some(t => t.question.includes('支付回调')))) {
    response.writeHead(400).end();
    return;
  }
  const quote = input.question.includes('错误引用') ? '最多重试 99 次' : evidence?.text.match(retryLimit)[0];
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
  if (input.question.includes('生产和测试环境分别')) {
    const conditions = input.passages.filter(p => retryLimit.test(p.text)).map(p => ({
      manualId: p.manualId, position: p.position, offset: p.offset, quote: p.text,
    }));
    items.splice(0, items.length, { item: '分环境重试次数', conditions });
  }
  if (input.question.includes('生产环境支付回调实际生效')) {
    const sources = input.passages.filter(p => /生产环境支付回调最多重试 [35] 次/.test(p.text));
    if (sources.length >= 2) {
      items.splice(0, items.length, {item:'生产环境支付回调实际生效的重试次数', conflict:sources.map(p => ({manualId:p.manualId, position:p.position, offset:p.offset, quote:p.text}))});
    }
  }
  if (items[0]?.conflict && input.question.includes('错误冲突引用')) items[0].conflict[1].quote = '最多重试 99 次';
  if (items[0]?.conflict && input.question.includes('重复冲突引用')) items[0].conflict[1] = items[0].conflict[0];
  if (input.question.includes('那每次隔多久')) {
    const source = input.passages.find(p => p.text.includes('支付回调每次重试间隔 30 秒。'));
    items.splice(0, items.length, source ? {item:'支付回调重试间隔',manualId:source.manualId,position:source.position,offset:source.offset,quote:'支付回调每次重试间隔 30 秒。'} : {item:'支付回调重试间隔',position:null,quote:''});
  }
  if (!payload.stream) { response.writeHead(400).end(); return; }
  response.writeHead(200, {'Content-Type':'text/event-stream'});
  const delta = content => response.write('data: ' + JSON.stringify({choices:[{delta:{content}}]}) + '\n\n');
  const planned = items.map(item => item.item);
  delta(JSON.stringify({items: planned}) + '\n');
  if (input.question.includes('漏答')) items.splice(1);
  // Split JSON across model deltas to exercise incremental decoding.
  for (let i=0; i<items.length; i++) {
    const line = JSON.stringify(items[i]) + '\n';
    delta(line.slice(0,7)); delta(line.slice(7));
    if (i === 0 && heldQuestions.has(input.question))
      await new Promise(resolve => heldQuestions.get(input.question).push(resolve))
    if (i === 0 && input.question.includes('等待版本整理')) {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 30000);
        releaseVersionAnswer = () => { clearTimeout(timer); resolve(); };
      });
      releaseVersionAnswer = null;
    }
    if (input.question.includes('多项刷新')) await new Promise(resolve => setTimeout(resolve, 700));
    if (i === 1 && input.question.includes('渐进')) {
      await new Promise(resolve=>setTimeout(resolve,input.question.includes('慢速') ? 31000 : 3000));
      if (input.question.includes('中断')) { response.end(); return; }
    }
  }
  delta('{"done":true}');
  response.write('data: ' + JSON.stringify({choices:[{delta:{},finish_reason:'stop'}]}) + '\n\n');
  response.end('data: [DONE]\n\n');
}).listen(18082, '127.0.0.1');
