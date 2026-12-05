import {test,expect} from '@playwright/test';

test.beforeEach(async ({page})=>{
  expect((await page.request.post('/api/accounts',{data:{account:'live-'+crypto.randomUUID(),password:'live-test-password'}})).ok()).toBe(true);
});

async function upload(page,name,text) {
  await page.goto('/');
  await page.getByLabel('选择 Markdown 手册').setInputFiles({name,mimeType:'text/markdown',buffer:Buffer.from(text)});
  await page.getByRole('button',{name:'上传手册'}).click();
  await expect(page.getByRole('listitem').filter({hasText:name})).toContainText('可提问');
}
async function ask(page,question) {
  await page.getByLabel('你的问题').fill(question);
  await page.evaluate(() => {
    window.liveStreamObservations = [];
    const started = performance.now();
    window.liveStreamObserver = new MutationObserver(() => {
      const panel = document.getElementById('answer');
      const pending = panel.textContent.includes('正在查找手册');
      const references = panel.querySelectorAll('a').length;
      if (references) window.liveStreamObservations.push({elapsedMs:Math.round(performance.now()-started),pending,references,
        missingItems:panel.querySelector('[aria-label="本次未找到原文依据"]')?.querySelectorAll('li').length || 0});
    });
    window.liveStreamObserver.observe(document.getElementById('answer'),{childList:true,subtree:true});
  });
  const responsePromise=page.waitForResponse(r=>r.url().endsWith('/questions') && r.request().method()==='POST');
  await page.getByRole('button',{name:'发送问题'}).click();
  const response=await responsePromise;
  expect(response.ok()).toBeTruthy();
  const body=await response.text();
  const events=body.trim().split('\n').map(line=>JSON.parse(line));
  expect(events.filter(e=>e.type==='error'), 'Model stream must complete without errors').toEqual([]);
  expect(events.at(-1).type).toBe('complete');
  await expect(page.getByRole('button',{name:'发送问题'})).toBeEnabled();
  const observations = await page.evaluate(() => { window.liveStreamObserver.disconnect(); return window.liveStreamObservations; });
  await test.info().attach('stream-observations',{body:JSON.stringify(observations,null,2),contentType:'application/json'});
  await test.info().attach('answer-events',{body:JSON.stringify({question,events},null,2),contentType:'application/json'});
  return page.getByRole('region',{name:'回答',exact:true});
}
async function select(page,names) {
  await page.goto('/');
  for(const name of names) await page.getByRole('checkbox',{name:'选择 '+name,exact:true}).check();
  await page.getByRole('button',{name:'询问所选手册'}).click();
}

async function openAndCheckCitation(page, citation, paragraph) {
  const quote = await citation.locator('..').locator('p').innerText();
  expect(quote.trim()).not.toBe('');
  await citation.click();
  await expect(page.locator('mark')).toHaveText(quote);
  await expect(page.locator('.source-passage')).toHaveText(paragraph);
}

test('真实模型：单手册、缺依据、追问与刷新后引用',async({page})=>{
  const name='真实联调支付说明.md';
  await upload(page,name,'支付回调失败后最多重试 3 次。\n\n支付回调每次重试间隔 30 秒。\n\n库存同步间隔 5 分钟。');
  await page.getByRole('listitem').filter({hasText:name}).getByText('提问',{exact:true}).click();
  const answer=await ask(page,'支付回调重试次数和告警接收人是什么？');
  await expect(answer).toContainText(/3\s*次/);
  await expect(page.getByRole('region',{name:'本次未找到原文依据',exact:true})).toContainText(/告警/);
  await ask(page,'那每次隔多久？');
  await expect(answer).toContainText(/30\s*秒/);
  await expect(answer).not.toContainText('5 分钟');
  await openAndCheckCitation(page, answer.getByRole('link'), '支付回调每次重试间隔 30 秒。');
  await page.getByRole('link',{name:'返回提问'}).click();
  await page.reload();
  await expect(page.getByRole('region',{name:'历史问答'})).toContainText(/3\s*次/);
  await expect(answer).toContainText(/30\s*秒/);
  await openAndCheckCitation(page, answer.getByRole('link'), '支付回调每次重试间隔 30 秒。');
});

test('真实模型：多文档范围限制与全部文档',async({page})=>{
  const docs=[['真实范围支付.md','支付回调最多重试 3 次。'],['真实范围订单.md','订单更新时间为支付成功后 2 分钟。'],['真实范围库存.md','库存释放条件为订单取消。'],['真实范围告警.md','告警接收人为值班研发。']];
  for(const [name,text] of docs) await upload(page,name,text);
  await select(page,docs.slice(0,3).map(d=>d[0]));
  const question='支付回调重试次数、订单更新时间、库存释放条件和告警接收人分别是什么？';
  const answer=await ask(page,question);
  await expect(page.getByRole('region',{name:'本次未找到原文依据',exact:true})).toContainText(/告警/);
  await expect(answer).toContainText(/3\s*次/);
  await expect(answer).toContainText(/2\s*分钟/);
  await expect(answer).toContainText('订单取消');
  await expect(answer).not.toContainText('值班研发');
  const observations = await page.evaluate(() => window.liveStreamObservations);
  expect(observations.some(o=>o.pending && o.references > 0 && o.missingItems === 0), 'Verified citations should appear before the real model finishes').toBeTruthy();
  for(const [name,text] of docs.slice(0,3)) {
    await openAndCheckCitation(page, answer.getByRole('link',{name:new RegExp(name)}), text);
    await page.getByRole('link',{name:'返回提问'}).click();
  }
  await page.goto('/');
  await page.getByRole('button',{name:'问全部文档'}).click();
  await ask(page,question);
  await expect(answer).toContainText('值班研发');
  await openAndCheckCitation(page, answer.getByRole('link',{name:/真实范围告警/}), '告警接收人为值班研发。');
});

test('真实模型：同条件冲突与不同环境区分',async({page})=>{
  const docs=[['真实冲突甲.md','生产环境支付回调最多重试 3 次。'],['真实冲突乙.md','生产环境支付回调最多重试 5 次。'],['真实测试环境.md','测试环境支付回调最多重试 8 次。']];
  for(const [name,text] of docs) await upload(page,name,text);
  await select(page,docs.slice(0,2).map(d=>d[0]));
  const answer=await ask(page,'生产环境支付回调实际生效的重试次数是多少？');
  await expect(answer).toContainText('来源存在冲突');
  await expect(answer).toContainText(/3\s*次/);
  await expect(answer).toContainText(/5\s*次/);
  await expect(page.getByRole('region',{name:'本次未找到原文依据',exact:true})).toContainText('实际生效');
  for(const [name,text] of docs.slice(0,2)) {
    await openAndCheckCitation(page, answer.getByRole('link',{name:new RegExp(name)}), text);
    await page.getByRole('link',{name:'返回提问'}).click();
  }
  await select(page,[docs[0][0],docs[2][0]]);
  await ask(page,'生产环境支付回调实际生效的重试次数是多少？');
  await expect(answer).toContainText(/3\s*次/);
  await expect(answer).not.toContainText('来源存在冲突');
  await expect(answer).not.toContainText(/8\s*次/);
});
