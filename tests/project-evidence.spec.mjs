import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';

async function post(client, url, data) {
  const response = await client.post(url, { data });
  expect(response.status(), await response.text()).toBe(200);
  return response.json();
}
const account = () => ({ account: 'team'+randomUUID().slice(0,8), password: 'member-password' });
test('共享文档可离线查询并定位，文件名不能证明团队批准', async ({ page,request }) => {
  await post(request, '/api/accounts', account());
  const project = await post(request, '/api/projects', {name:'发布资料'});
  const root = '/api/projects/'+project.id;
  await invite(request,page.request,root,account());
  await post(page.request, root+'/folders', {name:'发布'});
  await post(page.request, root+'/documents', {filename:'最终方案.md',folder:'发布',text:'发布窗口在每周四下午。'});
  const chat = await post(page.request,root+'/questions',{question:'发布窗口写了什么？'});
  expect(chat.answer).toContain('每周四下午');
  expect((await (await page.request.get(chat.citations[0].href)).json()).document.text).toContain('每周四下午');
  const review = await post(page.request,root+'/questions',{question:'发布窗口获批了吗？'});
  expect(review.answer).toContain('缺少');
  await page.goto('/projects.html?project='+project.id);
  await page.getByLabel('新文件夹').fill('归档');await page.getByRole('button',{name:'创建文件夹'}).click();
  await page.getByRole('combobox',{name:'最终方案.md 所在文件夹'}).selectOption('归档');
  await expect.poll(async()=>(await (await page.request.get(root+'/documents')).json())[0].folder).toBe('归档');
  await page.getByLabel('你的问题').fill('发布窗口写了什么？');
  await page.getByRole('button',{name:'发送问题'}).click();
  await expect(page.getByRole('article')).toContainText('每周四下午');
  await page.getByRole('link',{name:/最终方案/}).click();
  await expect(page.getByRole('blockquote')).toContainText('每周四下午');
});

async function invite(client,guest,root,user) {
  await post(guest,'/api/accounts',user);
  await post(client,root+'/members',{account:user.account});await post(guest,root+'/accept',{});
}
test('按版本主动分享，个人更新和旧引用各有固定原文',async({page,browser,baseURL})=>{
  const viewer=await browser.newContext({baseURL});
  try {
    await post(page.request,'/api/accounts',account());
    const project=await post(page.request,'/api/projects',{name:'个人分享'});
    const root='/api/projects/'+project.id;await invite(page.request,viewer.request,root,account());
    async function upload(url,text) {
      const r=await page.request.post(url,{multipart:{file:{name:'账务.md',mimeType:'text/markdown',buffer:Buffer.from(text)}}});
      expect(r.status()).toBe(201); const m=await r.json();
      await expect.poll(async()=>(await (await page.request.get('/api/manuals/'+m.id)).json()).latestAvailableVersion?.number).toBe(m.versions[0].number);
      return m.id;
    }
    const manual=await upload('/api/manuals','账务窗口在周一。'),versions='/api/manuals/'+manual+'/versions';
    await upload(versions,'账务窗口在周二。');
    const personalChat=await post(page.request,root+'/questions',{question:'账务窗口写了什么？'});
    await page.goto('/projects.html?project='+project.id);
    await page.getByLabel('个人手册版本').selectOption(manual+'/2');
    await page.getByRole('button',{name:'分享此版本'}).click();
    await expect(page.locator('#documents')).toContainText('v2');
    await upload(versions,'账务窗口在周三。');
    const ownPreview=await (await page.request.get(personalChat.citations[0].href)).json();
    expect(ownPreview.document.ref.kind).toBe('PERSONAL');
    expect((await page.request.delete(versions+'/2')).status()).toBe(409);
    expect((await viewer.request.get('/api/manuals/'+manual+'/versions/3/source/0')).status()).toBe(404);
    const old=await post(viewer.request,root+'/questions',{question:'账务窗口写了什么？'});
    expect(old.answer).toContain('周二');
    const src=(await (await viewer.request.get(root+'/search?q=账务窗口')).json()).hits[0].href;
    await post(page.request,root+'/shares',{manual,version:3});
    expect((await post(viewer.request,root+'/questions',{question:'账务窗口写了什么？'})).answer).toContain('周三');
    for(const href of [src,old.citations[0].href]) expect((await (await viewer.request.get(href)).json()).document.text).toContain('周二');
  } finally {await viewer.close();}
});
test('同一组正式与沙箱依据经过检索、业务、分支、时点、断连与重连',async({page,browser,baseURL},info)=>{
  test.setTimeout(150000);
  const limited=await browser.newContext({baseURL});
  try {
    await post(page.request,'/api/accounts',account());
    const project=await post(page.request,'/api/projects',{name:'跨模块决定'}),root='/api/projects/'+project.id;
    await invite(page.request,limited.request,root,account());
    const link=await post(page.request,root+'/repository',{repository:'team/collab'});
    const token='full-'+randomUUID(),limitedToken='limited-'+randomUUID();
    await post(page.request,root+'/connection',{token});await post(limited.request,root+'/connection',{token:limitedToken});
    for(const [iid,day] of [[1,'02'],[2,'02'],[3,'11'],[4,'19']]) {
      const event={object_kind:'merge_request',project:{id:12,path_with_namespace:'team/collab'},user:{username:'lead'},
        object_attributes:{iid,action:'approved',actioned_at:'2026-03-'+day+'T08:00:00Z',last_commit:{id:String(iid).repeat(40)}}};
      expect((await page.request.post(root+'/gitlab-events',{data:event,headers:{'X-Gitlab-Token':link.hookSecret}})).ok()).toBe(true);
    }
    const ask=(question,asOf,scope)=>post(page.request,root+'/questions',{question,asOf,scope});
    const q='正式环境扣款失败能再试几次？';
    const old=await ask(q,'2026-03-04',{branch:'maintenance'});
    expect(old.answer).toMatch(/3 次.*已获批/s);expect(old.answer).toContain('暂缓开发');expect(old.answer).toContain('发布后生效');
    const evidence=await Promise.all(old.citations.map(async c=>(await (await page.request.get(c.href)).json()).document));
    expect(evidence.some(d=>d.fileUrl.endsWith('#note_71'))).toBe(true);
    expect(evidence.some(d=>d.text==='下周一发布后生效。')).toBe(true);
    expect((await ask('现在能否开始开发？','2026-03-04',{mr:1})).answer).toContain('暂缓开发');
    expect((await ask(q,'2026-03-07',{issue:41})).answer).toContain('现恢复开发');
    expect((await ask(q,'2026-03-12',{mr:3})).answer).toContain('7 次');
    expect((await ask(q,'2026-03-12')).answer).toContain('无法确定替代关系');
    expect((await ask(q,'2026-03-20',{branch:'maintenance'})).answer).toContain('替代旧决定');
    expect((await ask('正式环境支付线上实际重试几次？','2026-03-04')).answer).toContain('部署或运行证据');
    expect((await ask('头像裁剪批准了吗？','2026-03-04')).citations).toEqual([]);
    const partial=await ask('支付失败后自动重试批准了吗？','2026-03-04',{mr:1});
    expect(partial.answer).toContain('缺少覆盖所问要求');expect(partial.answer).not.toContain('已获批');
    const refusal=await post(limited.request,root+'/questions',{question:q});expect(refusal.answer).toContain('无法确认正式环境');
    expect(refusal.citations).toEqual([]);
    const edit=await page.request.put(root+'/businesses',{data:{module:'payments',name:'支付',excluded:false}});expect(edit.ok()).toBe(true);
    await page.request.put(root+'/businesses',{data:{module:'common',name:'common',excluded:true}});
    for(const business of ['支付','orders']) {
      const decisions=await (await page.request.get(root+'/decisions',{params:{business}})).json();
      expect(decisions.some(d=>d.document.ref.path==='rules/production.md' && d.status==='已获批')).toBe(true);
    }
    const issueSearch=await (await page.request.get(root+'/search',{params:{q:'财务核对暗号'}})).json();
    const restricted=issueSearch.hits.find(h=>h.path.startsWith('#41')).href;
    expect((await limited.request.get(restricted)).status()).toBe(404);
    // Place the original conversation before the simulated edit, including on later reopens.
    const secret=await ask('财务核对暗号写了什么？','2026-03-19T01:00:00Z');
    expect(secret.answer).toContain('银杏');
    const denied=await (await limited.request.get(root+'/search',{params:{q:'财务核对暗号'}})).text();expect(denied).not.toContain('银杏');
    await page.goto('/projects.html?project='+project.id+'&branch=maintenance');
    await page.getByRole('combobox',{name:'小业务',exact:true}).selectOption('支付');
    await page.locator('#decisions').getByRole('button',{name:'rules/production.md'}).first().click();
    await expect(page.locator('#preview')).toContainText('正式环境');
    await page.getByRole('combobox',{name:'小业务',exact:true}).selectOption('');
    await page.getByLabel('检索词').fill('正式环境扣款重发');
    await page.getByRole('button',{name:'搜索资料'}).click();
    await page.locator('#matches').getByRole('button',{name:/production.md/}).first().click();
    await expect(page.locator('#preview')).toContainText('3 次');
    await page.getByLabel('你的问题').fill(q);await page.getByLabel('查询日期').fill('2026-03-04');
    await page.getByRole('button',{name:'发送问题'}).click();
    await expect(page.locator('#conversation article')).toContainText('暂缓开发');
    await page.locator('#conversation').getByRole('link',{name:/production.md/}).first().click();await expect(page.getByRole('blockquote')).toContainText('3 次');
    const guest=await limited.newPage();await guest.goto('/projects.html?project='+project.id);
    await guest.getByLabel('你的问题').fill(q);await guest.getByRole('button',{name:'发送问题'}).click();
    await expect(guest.getByRole('article')).toContainText('无法确认正式环境');
    expect((await page.request.post('http://127.0.0.1:18173/edit-issue?token='+token,{headers:{'PRIVATE-TOKEN':token}})).ok()).toBe(true);
    expect((await ask('财务核对暗号写了什么？')).answer).toContain('白杨');
    expect((await ask('财务核对暗号写了什么？','2026-03-20T00:59:59Z')).answer).toContain('银杏');
    expect((await ask('财务核对暗号写了什么？','2026-03-20T01:00:00Z')).answer).toContain('白杨');
    expect((await (await page.request.get(restricted)).json()).document.text).toContain('银杏');
    await page.request.delete(root+'/connection');
    expect((await page.request.get(restricted)).status()).toBe(404);
    const reopen=()=>page.request.get(root+'/conversations/'+secret.id).then(r=>r.json());
    expect((await reopen()).answer).not.toContain('银杏');
    await post(page.request,root+'/connection',{token});expect((await reopen()).answer).toContain('银杏');
    const replays=[
      {q:'正式环境扣款重发',expected:['rules/production.md','rules/next.md','rules/revision.md']},
      {q:'测试环境付款再试',expected:['rules/sandbox.md']},
      {q:'财务核对暗号',expected:['#41 扣款异常处理']},
    ];
    async function evaluate() {
      return Promise.all(replays.map(async ({q,expected})=>{
        const found=await (await page.request.get(root+'/search',{params:{q}})).json();
        const hits=found.hits.map(h=>h.path);
        return {q,config:found.config,expected,hits,missing:expected.filter(path=>!hits.includes(path))};
      }));
    }
    const before=await evaluate();
    await post(page.request,root+'/index/rebuild',{});
    const after=await evaluate();
    expect(after).toEqual(before);expect(after.flatMap(r=>r.missing)).toEqual([]);
    const again=await (await page.request.get(root+'/search',{params:{q:'财务核对暗号'}})).json();
    expect(again.hits.some(h=>h.path.startsWith('#41'))).toBe(true);
    expect((await (await page.request.get(restricted)).json()).document.text).toContain('银杏');
    await info.attach('检索回放',{body:JSON.stringify({before,after}),contentType:'application/json'});
  } finally {await limited.close();}
});

test('首次同步即保存票据正文，外仓同号票据不能成为当前票据的依据',async({request})=>{
  await post(request,'/api/accounts',account());
  const root='/api/projects/'+(await post(request,'/api/projects',{name:'同步归档'})).id;
  await post(request,root+'/repository',{repository:'team/collab'});
  const token='full-'+randomUUID();
  await post(request,root+'/connection',{token});
  await request.post('http://127.0.0.1:18173/edit-issue?token='+token,{headers:{'PRIVATE-TOKEN':token}});
  const old=await post(request,root+'/questions',{question:'财务核对暗号写了什么？',asOf:'2026-03-04'});
  expect(old.answer).toContain('银杏');
  const hits=await (await request.get(root+'/search',{params:{q:'正式环境支付失败重试',issue:41}})).json();
  expect(hits.hits.map(h=>h.path)).toContain('rules/production.md');
  expect(hits.hits.map(h=>h.path)).not.toContain('rules/next.md');
});

test('审批覆盖业务主体、附加动作与次数，原对话可追问理由并更正环境',async({page,request})=>{
  test.setTimeout(60000);
  const client=page.request;
  await post(client,'/api/accounts',account());
  const project=await post(client,'/api/projects',{name:'核对适用范围'}),root='/api/projects/'+project.id;
  await invite(client,request,root,account());
  const link=await post(client,root+'/repository',{repository:'team/collab'});
  await post(client,root+'/connection',{token:'full-'+randomUUID()});
  for(const iid of [1,2]){
    const data={object_kind:'merge_request',project:{id:12,path_with_namespace:'team/collab'},user:{username:'lead'},
      object_attributes:{iid,action:'approved',actioned_at:'2026-03-02T08:00:00Z',last_commit:{id:String(iid).repeat(40)}}};
    expect((await client.post(root+'/gitlab-events',{data,headers:{'X-Gitlab-Token':link.hookSecret}})).ok()).toBeTruthy();
  }
  const ask=(question,options={})=>post(client,root+'/questions',{question,...options});
  for(const question of ['正式环境退款失败后重试几次？','正式环境支付失败后重试并发送短信获批了吗？','正式环境支付失败后重试 99 次获批了吗？']){
    const reply=await ask(question,{scope:{mr:1}});
    expect(reply.answer).not.toContain('已获批');
  }
  const concise=await ask('正式环境支付重试几次？',{scope:{mr:1}});
  expect(concise.answer).toContain('3 次。 — 已获批');
  const first=await ask('沙箱支付失败后重试几次？',{asOf:'2026-03-05'});
  expect(first.answer).toContain('5 次');
  const follow=await ask('为什么？',{conversationId:first.id});
  expect(follow.answer).toContain('最终采纳原因未明确');
  expect(follow.answer).toContain('降低调试成本');
  expect((await request.post(root+'/questions',{data:{question:'为什么',conversationId:first.id}})).status()).toBe(404);
  await page.goto('/projects.html?project='+project.id+'&conversation='+follow.id);
  await page.getByLabel('你的问题').fill('我问的是正式环境');
  await page.getByRole('button',{name:'发送问题'}).click();
  await expect(page.locator('#conversation')).toContainText('上一条回答适用于沙箱');
  await expect(page.locator('#conversation')).toContainText('3 次');
  await page.getByLabel('你的问题').fill('为什么？');
  await page.getByRole('button',{name:'发送问题'}).click();
  await expect(page.locator('#conversation')).toContainText('避免重复扣款');
  await page.reload();
  await expect(page.locator('#conversation')).toContainText('避免重复扣款');
  await expect(page.getByRole('link',{name:'查看上一轮'})).toBeVisible();
  await client.delete(root+'/connection');
  await page.reload();
  await expect(page.locator('#conversation')).toContainText('无权查看');
  await expect(page.locator('#conversation')).not.toContainText('避免重复扣款');
});
