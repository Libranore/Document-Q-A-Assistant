import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'

async function post(api, path, data) {
  const response = await api.post(path, { data })
  expect(response.status(), await response.text()).toBe(200)
  return response.json()
}

const register = api => post(api, '/api/accounts', { account: 'chat-' + randomUUID(), password: 'synthetic-only' })
async function upload(api, id, text) {
  const path = '/api/manuals' + (id ? '/' + id + '/versions' : '')
  const created = await api.post(path, { multipart: { file: {
    name: '会话支付说明.md', mimeType: 'text/markdown', buffer: Buffer.from(text),
  } } })
  expect(created.status()).toBe(201)
  const manual = await created.json()
  await expect.poll(async () => (await (await api.get('/api/manuals/' + manual.id)).json())
    .latestAvailableVersion?.number, { timeout: 12000 }).toBe(id ? 2 : 1)
  return manual.id
}

test('同号 MR 先澄清，项目已完成会话可回读，撤权后隐藏标题、回答、引用和原文', async ({ page, request }, info) => {
  test.setTimeout(90000)
  const api = page.request
  await register(api)
  const other = await register(request)
  const { id } = await post(api, '/api/projects', { name: '支付问答' })
  const root = '/api/projects/' + id
  await post(api, root + '/members', { account: other.account })
  await post(request, root + '/accept', {})
  await post(api, '/api/gitlab/token', { token: 'pat-921' })
  await post(api, root + '/repositories', { repositoryIds: [31, 21] })
  const index = root + '/conversations?history=true'
  const q = '!12 正式环境支付失败后最多重试几次？'
  const named = await post(api, root + '/questions', { question: 'team/pay ' + q, scope: { repositoryId: 21 } })
  expect(named.answer).toContain('21 次')
  expect(await (await api.get(index)).json()).toContainEqual({ id: named.id, question: named.question })
  expect(await (await api.get(root + '/conversations')).json()).toEqual([])
  expect(await (await request.get(index)).json()).toEqual([])
  await page.goto('/workbench/p/' + id)
  await page.getByRole('link', { name: '项目问答' }).click()
  await page.getByLabel('你的问题').fill(q)
  await page.getByRole('button', { name: '发送问题' }).click()
  await expect(page.getByRole('button', { name: 'team/frontend', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'team/pay', exact: true }).click()
  const main = page.getByRole('main')
  await expect(main).toContainText('21 次', { timeout: 18000 })
  await expect(main).not.toContainText('31 次')
  await page.reload()
  await page.getByRole('region', { name: '项目问答历史' }).getByRole('button', { name: named.question, exact: true }).click()
  await expect(main).toContainText('21 次', { timeout: 15000 })
  await main.getByRole('button', { name: /Spec\.md/i }).first().click()
  const source = page.getByRole('dialog', { name: '原文及批准记录' })
  await expect(source).toContainText('21 次')
  await page.screenshot({ path: info.outputPath('project-history.png') })
  const mixed = await post(api, root + '/questions', { question: 'team/frontend ' + q + ' 对比 team/pay' })
  expect(mixed.question).toContain('team/pay')
  const revoke = 'http://127.0.0.1:18173/source-state?user=921&repo=21&mode=revoke'
  await api.post(revoke)
  try {
    await expect(page.locator('body')).not.toContainText('21 次', { timeout: 14000 })
    await expect(main).not.toContainText('team/pay', { timeout: 14000 })
    expect(await (await api.get(index)).text()).not.toContain('team/pay')
    const detail = await api.get(root + '/conversations/' + mixed.id)
    expect(detail.status()).toBe(200)
    expect((await detail.json()).question).toBe('所选资料不可读')
    const reopened = await api.get(root + '/conversations/' + named.id)
    expect(await reopened.text()).not.toMatch(/team\/pay|21 次/)
    expect((await api.get(named.citations[0].href)).status()).toBe(404)
    expect((await request.get(named.citations[0].href)).status()).toBe(404)
  } finally { await api.delete(revoke) }
  await post(api, root + '/sync', {})
  expect((await (await api.get(root + '/conversations/' + mixed.id)).json()).question).toBe(mixed.question)
  expect(await (await api.get(index)).json()).toContainEqual({ id: mixed.id, question: mixed.question })
})

test('项目首次读取发现授权过期仍能问本地资料并从历史回读', async ({ request: api }) => {
  await register(api)
  const { id } = await post(api, '/api/projects', { name: '本地问答' })
  const root = '/api/projects/' + id
  await post(api, root + '/documents', { filename: '本地支付.md', text: '正式环境支付失败后最多重试 6 次。' })
  await post(api, '/api/gitlab/token', { token: 'pat-922' })
  await post(api, root + '/repositories', { repositoryIds: [31, 21] })
  await api.post('http://127.0.0.1:18173/deny?token=pat-922')
  const question = '正式环境支付失败后最多重试几次？'
  const reply = await post(api, root + '/questions', { question })
  expect(reply.answer).toContain('6 次')
  expect(reply.answer).not.toMatch(/21 次|31 次/)
  expect(await (await api.get('/api/gitlab')).json()).toMatchObject({ expired: true })
  expect(await (await api.get(root + '/conversations?history=true')).json()).toContainEqual({ id: reply.id, question })
  const reopened = await (await api.get(root + '/conversations/' + reply.id)).json()
  expect(reopened.answer).toContain('6 次')
  expect((await api.get(reopened.citations[0].href)).status()).toBe(200)
  const local = await post(api, root + '/questions', { question: 'docs/pay.md ' + question, scope: { repositoryId: 0 } })
  expect(await (await api.get(root + '/conversations?history=true')).json()).toContainEqual({ id: local.id, question: 'docs/pay.md ' + question })
})

test('个人会话保留范围与追问，更新归档后从历史回读首版原段落，另一账号不可读', async ({ page, request }, info) => {
  const api = page.request
  await register(api)
  await register(request)
  const id = await upload(api, null, '支付回调最多重试 3 次。\n\n支付回调每次重试间隔 30 秒。\n\n库存同步间隔 5 分钟。')
  const index = '/api/conversations'
  const listing = await api.get(index)
  expect(listing.status()).toBe(200)
  expect(listing.headers()['cache-control']).toContain('no-store')
  expect(await listing.json()).toEqual([])
  expect((await api.get(index, { headers: { 'X-Session-Generation': 'old' } })).status()).toBe(409)
  await page.goto('/workbench/')
  await page.getByRole('link', { name: '个人问答' }).click()
  const pick = page.getByLabel(/会话支付说明.md/)
  await pick.check()
  expect((await pick.boundingBox()).width).toBeLessThan(32)
  const question = '支付回调最多重试多少次？'
  const ask = async text => {
    await page.getByLabel('你的问题').fill(text)
    await page.getByRole('button', { name: '发送问题' }).click()
  }
  await ask(question)
  await expect(page.getByText('最多重试 3 次', { exact: true })).toBeVisible()
  await ask('那每次隔多久？')
  await expect(page.getByText(/每次重试间隔 30 秒/)).toBeVisible()
  const [entry] = await (await api.get(index)).json()
  expect(entry.question).toBe(question)
  const turns = await (await api.get(index + '/' + entry.id)).json()
  expect(turns).toHaveLength(2)
  expect(turns[1].events[0].scope).toMatchObject([{ id, version: 1 }])
  await upload(api, id, '支付回调最多重试 8 次。')
  await post(api, '/api/manuals/' + id + '/versions/1/archive', {})
  await page.reload()
  await page.getByRole('button', { name: question }).click()
  await page.getByRole('button', { name: /会话支付说明.md · V1/ }).first().click()
  await expect(page.locator('mark')).toHaveText('最多重试 3 次')
  await expect(page.getByRole('dialog')).not.toContainText('重试 8 次')
  await page.keyboard.press('Escape')
  await page.screenshot({ path: info.outputPath('personal-history.png') })
  expect(await (await request.get(index)).json()).toEqual([])
  expect((await request.get(index + '/' + entry.id)).status()).toBe(404)
  expect((await request.get('/api/manuals/' + id + '/versions/1/source/0')).status()).toBe(404)
})

test('历史每页至多二十项，翻页时仍单独核对当前会话',async({page})=>{
  test.setTimeout(120000)
  const api=page.request
  await register(api)
  const {id}=await post(api,'/api/projects',{name:'分页历史'})
  const root='/api/projects/'+id
  await post(api,root+'/documents',{filename:'本地支付.md',text:'正式环境支付失败后最多重试 6 次。'})
  const turns=[]
  for(let n=1;n<=21;n++) turns.push(await post(api,root+'/questions',{
    question:n+' 正式环境支付失败后最多重试几次？',scope:{repositoryId:0}}))
  const index=root+'/conversations?history=true'
  const first=await api.get(index)
  expect(await first.json()).toHaveLength(20)
  expect(first.headers()['x-history-next']).toBe('20')
  expect(await (await api.get(index+'&offset=20')).json()).toEqual([{id:turns[0].id,question:turns[0].question}])
  expect((await api.get(index+'&offset=-1')).status()).toBe(400)
  await page.goto('/workbench/p/'+id)
  await page.getByRole('link',{name:'项目问答'}).click()
  await page.getByRole('button',{name:turns[20].question,exact:true}).click()
  const current=page.getByRole('article',{name:'当前会话'})
  await expect(current).toContainText(turns[20].question)
  await page.getByRole('button',{name:'较早会话'}).click()
  await expect(page.getByRole('button',{name:turns[0].question,exact:true})).toBeVisible()
  await expect(current).toContainText(turns[20].question)
  await page.getByRole('button',{name:'较新会话'}).click()
  await expect(page.getByRole('button',{name:turns[20].question,exact:true})).toBeVisible()
})

import {startApp,stop} from './runtime-app.mjs'

async function withHistoryServer(browser,run) {
  const baseURL='http://127.0.0.1:18308'
  const app=startApp(18308,18174,{DELIVERY_SYNC_PERIOD_MS:'3600000',WORKBENCH_ENABLED:'true',
    DELIVERY_JDBC_URL:'jdbc:h2:mem:history;MODE=PostgreSQL;DB_CLOSE_DELAY=-1'})
  const context=await browser.newContext({baseURL})
  const page=await context.newPage()
  try {
    await expect.poll(async()=> (await page.request.get('/projects.html').catch(()=>null))?.status(),
      {timeout:35000}).toBe(200)
    await run(page)
  } finally {
    await context.close()
    await stop(app)
  }
}

test('首次同步失败后项目问答只核权，两轮轮询不再拉取 MR 清单',async({browser})=>{
  test.setTimeout(60000)
  await withHistoryServer(browser,async page=>{
    const api=page.request
    await register(api)
    const {id}=await post(api,'/api/projects',{name:'同步失败'})
    const root='/api/projects/'+id
    await post(api,'/api/gitlab/token',{token:'pat-9908'})
    await post(api,root+'/repositories',{repositoryIds:[31]})
    const counts=async()=> (await api.get('http://127.0.0.1:18173/history-calls?user=9908')).json()
    // Legacy association performs the initial attempt before any GET or scheduled sync.
    const initial=await counts()
    expect(initial.lists).toBeGreaterThan(0)
    await page.goto('/workbench/p/'+id)
    await page.getByRole('link',{name:'项目问答'}).click()
    const poll=()=>page.waitForResponse(r=>r.url().endsWith(root+'/repositories'))
    const first=await poll()
    expect(await first.json()).toMatchObject({partial:true})
    const before=await counts()
    for(let i=0;i<2;i++) expect(await (await poll()).json()).toMatchObject({partial:true})
    const after=await counts()
    console.log({initial,before,after})
    expect(after.access-before.access).toBeGreaterThanOrEqual(2)
    expect(after.lists).toBe(before.lists)
  })
})

test('双标签只读取当前页，同号 MR 撤权后翻页不能复现旧标题',async({browser})=>{
  test.setTimeout(420000)
  await withHistoryServer(browser,async page=>{
    const total=process.env.HISTORY_LOAD_TEST==='true'?1000:22
    const api=page.request
    await register(api)
    const {id}=await post(api,'/api/projects',{name:'历史双标签'})
    const root='/api/projects/'+id
    const path=root+'/conversations?history=true'
    const git='http://127.0.0.1:18173'
    const counts=async()=> (await api.get(git+'/history-calls?user=928')).json()
    await post(api,root+'/documents',{filename:'本地支付.md',text:'正式环境支付失败后最多重试 6 次。'})
    for(let n=1;n<=total-2;n++)
      await post(api,root+'/questions',{question:n+' 正式环境支付失败后最多重试几次？',scope:{repositoryId:0}})
    await post(api,'/api/gitlab/token',{token:'pat-928'})
    await post(api,root+'/repositories',{repositoryIds:[31,21]})
    await post(api,root+'/sync',{})
    const ask=(name,repositoryId)=>post(api,root+'/questions',{
      question:name+' !12 正式环境支付失败后最多重试几次？',scope:{repositoryId}})
    const pay=await ask('team/pay',21)
    const front=await ask('team/frontend',31)
    expect(pay.answer).toContain('21 次')
    expect(front.answer).toContain('31 次')
    const tabs=[page,await page.context().newPage()]
    const before=await counts()
    await Promise.all(tabs.map(async(tab,i)=>{
      await tab.goto('/workbench/p/'+id)
      const response=tab.waitForResponse(r=>r.url().endsWith(path))
      const start=Date.now()
      await tab.getByRole('link',{name:'项目问答'}).click()
      const entries=await (await response).json()
      console.log({total,tab:i,rows:entries.length,ms:Date.now()-start})
      expect(entries).toHaveLength(20)
      await tab.getByRole('button',{name:pay.question,exact:true}).click()
      await expect(tab.getByRole('article',{name:'当前会话'})).toContainText('21 次')
    }))
    console.log({before,after:await counts()})
    const revoke=git+'/source-state?user=928&repo=21&mode=revoke'
    await api.post(revoke)
    try {
      for(const tab of tabs) {
        await tab.getByRole('button',{name:'较早会话'}).click()
        await tab.getByRole('button',{name:'较新会话'}).click()
        await expect(tab.getByRole('button',{name:front.question,exact:true})).toBeVisible()
        await expect(tab.getByRole('main')).not.toContainText(/team\/pay|21 次/,{timeout:16000})
      }
      expect((await api.get(pay.citations[0].href)).ok()).toBeFalsy()
    } finally { await api.delete(revoke) }
  })
})
