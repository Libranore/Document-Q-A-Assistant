import { test, expect } from '@playwright/test'
import { randomUUID, createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { startApp, stop } from './runtime-app.mjs'
import { startRedis } from './redis-server.mjs'

async function post(api, url, data = {}) {
  const response = await api.post(url, { data })
  expect(response.status(), await response.text()).toBe(200)
  return response.json()
}

async function project(api) {
  await post(api, '/api/accounts', { account: 'fusion-' + randomUUID(), password: 'synthetic-only' })
  return '/api/projects/' + (await post(api, '/api/projects', { name: '证据范围' })).id
}

test('业务关联只用当前选定仓库和时点，同号 MR 不合并，解除关联后不命中', async ({ request }) => {
  const root = await project(request)
  // Dedicated fixture identity. The repository management suite revokes its own account.
  await post(request, '/api/gitlab/token', { token: 'pat-924' })
  await post(request, root + '/repositories', { repositoryIds: [21, 31] })
  await post(request, root + '/sync')
  async function find(extra) {
    const response = await request.get(root + '/search', { params: { q: '列出 !12 关联资料', mr: 12, asOf: '2026-04-03', ...extra } })
    expect(response.status()).toBe(200)
    return (await response.json()).hits
  }
  const both = await find({})
  expect([...new Set(both.map(h => h.repositoryId))].sort()).toEqual([21, 31])
  expect(both.every(h => h.ranks.relation > 0 && h.mr === 12)).toBeTruthy()
  const restricted = await find({ source: '21' })
  expect(restricted.length).toBeGreaterThan(0)
  for (const h of restricted) {
    expect(h.repositoryId).toBe(21)
    expect((await request.get(h.href)).status()).toBe(200)
  }
  expect(await find({ branch: 'unrelated-branch' })).toEqual([])
  expect((await request.delete(root + '/repositories/21')).ok()).toBeTruthy()
  expect(await find({ source: '21' })).toEqual([])
  expect((await request.get(restricted[0].href)).status()).toBe(404)
})

test('关系与精确命中去重，冲突版本保留，严格选材和撤回仍以原文为准', async ({ request }) => {
  const root = await project(request)
  const upload = text => post(request, root + '/documents', { filename: '规则.md', text: '# 业务：售后\n' + text })
  const one = await upload('凭发票办理。')
  const two = await upload('无需发票。')
  const search = async () => (await (await request.get(root + '/search', { params: { q: '售后' } })).json()).hits
  const first = await search()
  expect(first).toHaveLength(2)
  for (const item of first) {
    expect(item.ranks.keyword).toBeGreaterThan(0)
    expect(item.ranks.relation).toBeGreaterThan(0)
  }
  const scope = { mode: 'strict', references: [{ document: one.id, version: 1 }] }
  const answer = await post(request, root + '/questions/selected', { question: '售后原文写了什么？', scope })
  expect(answer.answer).toContain('凭发票')
  expect(JSON.stringify(answer)).not.toContain('无需发票')
  const href = first.find(h => h.passage.includes('无需')).href
  expect((await request.delete(root + '/documents/' + two.id, { headers: { 'X-Confirm-Version': '1' } })).status()).toBe(204)
  expect(await search()).toHaveLength(1)
  expect((await request.get(href)).status()).toBe(404)
})

test('融合检索在请求期间解除仓库关联必须丢弃整份旧结果，零分不能截断本地别名', async ({playwright}) => {
  test.setTimeout(60000)
  let interrupt
  let id
  const digest = input => createHash('sha256').update(input).digest('hex')
  const index = createServer(async (req,res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    if (interrupt) {
      const action = interrupt
      interrupt = null
      await action()
    }
    const terms = JSON.parse(raw).query.bool.should.terms.terms
    const hits = [{_id:id, _score:terms.includes(digest('支付')) ? 1 : 0}]
    res.end(JSON.stringify({timed_out:false,_shards:{failed:0},hits:{hits}}))
  })
  index.listen(0,'127.0.0.1')
  await once(index,'listening')
  const redis = startRedis(20474)
  const app = startApp(20485,20474,{KEYWORD_URL:'http://127.0.0.1:'+index.address().port,
    DELIVERY_SYNC_PERIOD_MS:'3600000', DELIVERY_SEARCH_CACHE:'false', BRIEF_NAMESRV:'', SEMANTIC_ACTIVE_SPACE:''})
  const api = await playwright.request.newContext({baseURL:'http://127.0.0.1:20485'})
  try {
    await expect.poll(async () => (await api.get('/projects.html').catch(()=>null))?.status(),{timeout:35000}).toBe(200)
    const root = await project(api)
    const doc = await post(api,root+'/documents',{filename:'指南.md',text:'支付需要确认。'})
    id = digest(root.split('/').at(-1)+'|'+doc.id+'|1')
    const search = q => api.get(root+'/search',{params:{q}})
    const alias = await (await search('付款')).json()
    expect(alias.coverage.keyword).toBeUndefined()
    expect.soft(alias.hits).toHaveLength(1)
    expect((await (await search('支付')).json()).hits).toHaveLength(1)
    await post(api,'/api/gitlab/token',{token:'pat-926'})
    await post(api,root+'/repositories',{repositoryIds:[21,31]})
    await post(api,root+'/sync')
    const query = '列出 !12 关联资料'
    const before = await (await search(query)).json()
    expect(before.hits.some(h=>h.repositoryId===21)).toBeTruthy()
    const deny = 'http://127.0.0.1:18173/source-state?user=926&repo=issue-21&mode=revoke'
    const issueQuery = '发布验收 21'
    expect((await (await search(issueQuery)).json()).hits.some(h=>h.passage.includes('发布验收 21'))).toBeTruthy()
    interrupt = async () => { await api.post(deny) }
    try {
      const revoked = await search(issueQuery)
      expect(interrupt).toBeNull()
      expect.soft([404,409]).toContain(revoked.status())
      expect.soft(await revoked.text()).not.toContain('发布验收 21')
    } finally { await api.delete(deny) }
    for (const kind of ['note', 'mr', 'file']) {
      const endpoint = deny.replace('issue-21', kind+'-21')
      interrupt = async () => { await api.post(endpoint) }
      try {
        const denied = await search(query)
        expect(interrupt, kind).toBeNull()
        expect.soft([404,409], kind).toContain(denied.status())
        expect.soft(await denied.text(), kind).not.toContain('team/pay')
      } finally { await api.delete(endpoint) }
    }
    let detached
    interrupt = async () => { detached = (await api.delete(root+'/repositories/21')).status() }
    const stale = await search(query)
    expect(detached).toBe(200)
    expect.soft([404,409]).toContain(stale.status())
    expect.soft(await stale.text()).not.toContain('team/pay')
    const after = await (await search(query)).json()
    expect(after.hits.some(h=>h.repositoryId===21)).toBeFalsy()
    expect(after.hits.some(h=>h.repositoryId===31)).toBeTruthy()
  } finally {
    await api.dispose()
    await stop(app)
    await stop(redis)
    index.close()
  }
})
