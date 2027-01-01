import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';

export const projectApi = '/api/projects';
export function credentials(prefix) {
  return { account: prefix + randomUUID().slice(0, 8), password: 'test-only-strong-password' };
}
export async function post(client, url, data) {
  const result = await client.post(url, { data });
  expect(result.status(), await result.text()).toBe(200);
  return result.json();
}

test('两个账号接受邀请前后、移除后以及个人会话的访问范围', async ({ request, playwright, baseURL }) => {
  const guest = await playwright.request.newContext({ baseURL });
  try {
    const owner = credentials('owner'), member = credentials('member');
    await post(request, '/api/accounts', owner);
    await post(guest, '/api/accounts', member);
    const project = await post(request, projectApi, { name: '私有支付项目' });
    const path = projectApi + '/' + project.id;
    await post(request, path + '/members', { account: member.account });
    expect((await guest.get(path)).status()).toBe(404);
    await post(guest, path + '/accept', {});
    expect((await guest.get(path)).status()).toBe(200);
    const chat = await post(guest, path + '/questions', { question: '支付失败几次？' });
    expect((await request.get(path + '/conversations/' + chat.id)).status()).toBe(404);
    expect((await guest.get(path + '/conversations/' + chat.id)).status()).toBe(200);
    expect((await request.delete(path + '/members/' + member.account)).ok()).toBe(true);
    expect((await guest.get(path)).status()).toBe(404);
    expect((await guest.get(path + '/conversations/' + chat.id)).status()).toBe(404);
  } finally { await guest.dispose(); }
});

test('网页上的邀请、接受、私有会话链接与移除', async ({ page, browser, baseURL }) => {
  const guest = await browser.newPage({baseURL});
  const owner = credentials('owner'), member = credentials('member');
  async function register(view, user) {
    await view.goto('/projects.html');
    await view.getByLabel('账号', {exact:true}).fill(user.account);
    await view.getByLabel('密码', {exact:true}).fill(user.password);
    await view.getByRole('button', {name:'注册'}).click();
    await expect(view.getByLabel('项目名称')).toBeVisible();
  }
  try {
    await register(page, owner);
    await register(guest, member);
    await page.getByLabel('项目名称').fill('私有支付项目');
    await page.getByRole('button', {name:'创建项目'}).click();
    await page.getByLabel('受邀账号').fill(member.account);
    await page.getByRole('button', {name:'邀请成员'}).click();
    await expect(page.getByText(member.account + ' · 待接受')).toBeVisible();
    const projectLink = page.url();
    await guest.goto(projectLink);
    await expect(guest.getByRole('alert')).toContainText('无权查看');
    await guest.goto('/projects.html');
    await guest.getByRole('button', {name:'接受邀请'}).click();
    await guest.getByLabel('你的问题').fill('支付失败几次？');
    await guest.getByRole('button', {name:'发送问题'}).click();
    await expect(guest.getByRole('article')).toContainText('支付失败几次');
    await page.goto(guest.url());
    await expect(page.getByRole('alert')).toContainText('无权查看');
    await page.goto(projectLink);
    await page.getByRole('button', {name:'移除 ' + member.account}).click();
    await guest.reload();
    await expect(guest.getByRole('alert')).toContainText('无权查看');
    await expect(guest.getByRole('article')).toHaveCount(0);
  } finally { await guest.close(); }
});

test('成员查看自己的连接状态，连接失败时保留上次成功时间', async ({request})=>{
  await post(request, '/api/accounts', credentials('sync'));
  const p=await post(request, projectApi,{name:'仓库'});
  const r=await request.get(projectApi+'/'+p.id+'/connection');
  expect(r.ok()).toBe(true);
  expect(await r.json()).toMatchObject({connected:false,lastSuccess:null});
});

test('同路径的新仓库不能接管原审批记录或连接',async({request})=>{
  await post(request,'/api/accounts',credentials('pinned'));
  const root=projectApi+'/'+(await post(request,projectApi,{name:'固定来源'})).id;
  await post(request,root+'/repository',{repository:'team/typo'});
  const {hookSecret}=await post(request,root+'/repository',{repository:'team/pay'});
  const token=randomUUID();
  const original=await post(request,root+'/connection',{token});
  expect(original.repositoryId).toBe(21);
  await request.post('http://127.0.0.1:18173/replace?token='+token);
  expect(await post(request,root+'/sync',{})).toMatchObject({connected:false,lastSuccess:original.lastSuccess});
  expect((await request.post(root+'/connection',{data:{token}})).status()).toBe(409);
  expect((await request.post(root+'/gitlab-events',{headers:{'X-Gitlab-Token':hookSecret},data:{
    project:{id:22,path_with_namespace:'team/pay'},object_kind:'merge_request',object_attributes:{iid:1,action:'update'}
  }})).status()).toBe(400);
});

test('同一审批时间线通过 API 和网页回读，撤回、再批准和只改代码各有出处',async({page,request})=>{
  test.setTimeout(90000);
  const user=credentials('history');
  await post(request,'/api/accounts',user);
  const p=await post(request,projectApi,{name:'支付审阅'});
  const root=projectApi+'/'+p.id;
  const {hookSecret}=await post(request,root+'/repository',{repository:'team/pay'});
  const token=randomUUID();
  const connection=await post(request,root+'/connection',{token});
  expect(connection.connected).toBe(true);
  const shaA='a'.repeat(40), shaB='b'.repeat(40);
  for(const [day,action,sha] of [[2,'approved',shaA],[5,'approved',shaB],[7,'unapproved',shaB],[9,'approved',shaB]]){
    const payload={object_kind:'merge_request',project:{id:21,path_with_namespace:'team/pay'},user:{username:'lin'},
      object_attributes:{iid:1,action,actioned_at:'2026-04-0'+day+'T02:00:00Z',last_commit:{id:sha}}};
    for(let i=0;i<2;i++) expect((await request.post(root+'/gitlab-events',{headers:{'X-Gitlab-Token':hookSecret},data:payload})).ok()).toBe(true);
  }
  let saved;
  for(const [day,expected] of [['03',/3 次。 — 已获批/],['04',/5 次。 — 待核实/],['06',/5 次。 — 已获批/],
    ['08',/5 次。 — 整体批准已撤回/],['10',/5 次。 — 已获批/]]){
    const chat=await post(request,root+'/questions',{question:'支付失败后重试几次？',asOf:'2026-04-'+day});
    expect(chat.answer).toMatch(expected);
    const citation=chat.citations.at(-1);
    const view=await (await request.get(citation.href)).json();
    expect(view.document.ref.sha).toBe(day==='03'?shaA:shaB);
    if(day==='10') {
      saved=chat;
      const events=view.document.reviews.filter(r=>r.action==='approved');
      expect(events).toHaveLength(2);
      expect(events[0].actor).toBe('lin');
    }
  }
  const code=await post(request,root+'/questions',{question:'最新代码经过审阅吗？',asOf:'2026-04-12'});
  expect(code.answer).toContain('尚未找到对这一提交的个人审阅记录');
  await page.goto('/projects.html');
  await page.getByLabel('账号',{exact:true}).fill(user.account);
  await page.getByLabel('密码',{exact:true}).fill(user.password);
  await page.getByRole('button',{name:'登录'}).click();
  await page.getByRole('button',{name:'进入项目'}).click();
  await expect(page.getByText(/team\/pay · 已连接/)).toBeVisible();
  await page.getByLabel('你的问题').fill('支付失败后重试几次？');
  await page.getByLabel('查询日期').fill('2026-04-08');
  // 后台查证可能经历多次进度刷新，等当前会话完成后再检查页面渲染。
  const completed=page.waitForResponse(async response=>{
    const id=new URL(page.url()).searchParams.get('conversation');
    return id && new URL(response.url()).pathname===root+'/conversations/'+id &&
      response.ok() && (await response.json()).run?.status==='complete';
  },{timeout:35000});
  await Promise.all([completed,page.getByRole('button',{name:'发送问题'}).click()]);
  await expect(page.getByRole('article')).toContainText('5 次。 — 整体批准已撤回');
  await page.getByRole('link',{name:/bbbbbbbb 原文及批准记录/}).click();
  await expect(page.getByRole('blockquote')).toContainText('5 次');
  await expect(page.getByRole('link',{name:/lin · 整体批准已撤回/})).toBeVisible();
  await page.getByRole('button',{name:'展开审批历史'}).click();
  await expect(page.getByRole('heading',{name:'可读的审批历史'})).toBeVisible();
  const sandbox=await post(request,root+'/questions',{question:'沙箱重试几次？'});
  expect(sandbox.answer).toContain('无法确认沙箱'); expect(sandbox.citations).toEqual([]);
  const current=await post(request,root+'/questions',{question:'支付失败后重试几次？'});
  const last=current.citations.at(-1).href;
  expect((await (await request.get(last)).json()).document.reviews.some(r=>r.rules.includes('维护者'))).toBe(true);
  await request.post('http://127.0.0.1:18173/hide-rules?token='+token);
  expect((await (await request.get(last)).json()).document.reviews.some(r=>r.rules.includes('维护者'))).toBe(false);
  // No webhook arrives for this note. A scheduled reconciliation must recover it once.
  await request.post('http://127.0.0.1:18173/add-note?token='+token);
  await expect.poll(async()=>{
    const evidence=await (await request.get(last+'?expand=true')).json();
    return evidence.history.flatMap(d=>d.reviews).filter(r=>r.note==='35').length;
  },{timeout:20000}).toBe(1);
  await request.post('http://127.0.0.1:18173/deny?token='+token);
  const beforeFailure=await (await request.get(root+'/connection')).json();
  const failed=await post(request,root+'/sync',{});
  expect(failed).toMatchObject({connected:false,lastSuccess:beforeFailure.lastSuccess});
  const hidden=await (await request.get(root+'/conversations/'+saved.id)).json();
  expect(hidden.citations).toEqual([]);
  expect(hidden.answer).not.toContain('5 次');
  expect((await request.get(saved.citations.at(-1).href)).ok()).toBe(false);
});
