import { test, expect } from '@playwright/test'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { startRedis } from './redis-server.mjs'
import { startApp, stop } from './runtime-app.mjs'

const port = 19330
const baseURL = 'http://127.0.0.1:' + port
const endpoint = 'http://127.0.0.1:19331'
const login = () => ({ account: 'keyword-' + randomUUID(), password: 'synthetic-only' })
const upload = text => ({ filename: '支付接口.md', text })
async function post(api, path, data) {
  const response = await api.post(path, { data })
  expect(response.status(), await response.text()).toBe(200)
  return response.json()
}
const search = async (api, root, q) => {
  const response = await api.get(root + '/search', { params: { q } })
  expect(response.status()).toBe(200)
  return response.json()
}
async function open(api) {
  await expect.poll(async () => (await api.get('/projects.html').catch(() => null))?.status(),
    { timeout: 35000 }).toBe(200)
  await post(api, '/api/accounts', login())
  return '/api/projects/' + (await post(api, '/api/projects', { name: '关键词' })).id
}
function server(info, config = {}) {
  return startApp(port, 19332, { DELIVERY_JDBC_URL: 'jdbc:h2:mem:keyword;MODE=PostgreSQL;DB_CLOSE_DELAY=-1',
    DELIVERY_DB_USER: '', DELIVERY_DB_PASSWORD: '', DELIVERY_GITLAB_URL: 'http://127.0.0.1:19333',
    MANUAL_MODEL_URL: 'http://127.0.0.1:19334/v1/chat/completions', KEYWORD_URL: endpoint,
    JAVA_TOOL_OPTIONS: '"-Duser.home=' + info.outputDir + '"', LOGGING_FILE_NAME: info.outputPath('app.log'),
    WORKBENCH_ENABLED: 'true', BRIEF_NAMESRV: '', ...config })
}

async function sameCode(api, root, indexed) {
  const pay = 'PAY_404 如何处理，处理方法：订单不存在。'
  const refund = 'PAY_404 表示退款过期。'
  const doc = await post(api, root + '/documents', upload('# 支付\n' + pay + '\n# 退款\n' + refund))
  const query = '退款 PAY_404'
  if (indexed) await expect.poll(async () => (await search(api, root, query)).keywordNotice, { timeout: 25000 }).toBe('')
  const result = await search(api, root, query)
  expect(result.hits.map(h => h.passage)).toEqual([refund])
  expect((await (await api.get(result.hits[0].href)).json()).document.text).toBe(refund)
  expect((await search(api, root, '支付 PAY_404')).hits.map(h => h.passage)).toEqual([pay])
  expect((await search(api, root, 'PAY_404')).hits.map(h => h.passage)).toEqual([pay, refund])
  const scope = { mode: 'strict', references: [{ document: doc.id, version: 1 }] }
  const ask = question => post(api, root + '/questions/selected', { question, scope })
  const qualified = '退款 PAY_404 如何处理？'
  expect((await search(api, root, qualified)).hits.map(h => h.passage)).toEqual([refund])
  expect((await ask(qualified)).citations.map(c => c.quote)).toEqual([refund])
  expect((await ask('退款 PAY_404 处理方法？')).citations.map(c => c.quote)).toEqual([refund])
  const generic = await ask('PAY_404 如何处理？')
  expect(generic.answer).toContain('冲突')
  expect(generic.citations.map(c => c.quote)).toEqual([pay, refund])
  const answer = await ask(query)
  expect(answer.answer).toContain(refund)
  expect(answer.answer).not.toContain(pay)
  const ambiguous = await ask('PAY_404')
  expect(ambiguous.answer).toContain('冲突')
  expect(ambiguous.citations.map(c => c.quote)).toEqual([pay, refund])
}

test('同码不同章节按问题限定选择原文，未限定时提示潜在冲突', async ({ playwright }, info) => {
  const app = server(info)
  const api = await playwright.request.newContext({ baseURL })
  try {
    await sameCode(api, await open(api), false)
  } finally {
    await api.dispose()
    await stop(app)
  }
})

test('关键词服务离线明确告知缺口，限定路径与标识符边界，原文仍可核对', async ({ playwright }, info) => {
  const app = server(info)
  const api = await playwright.request.newContext({ baseURL })
  try {
    const root = await open(api)
    const exact = '渠道冻结请查 /v1/pay、PAY_404、PaymentRouter。'
    await post(api, root + '/documents', upload('/v1/payments、PAY_4040、PaymentRouterExt。'))
    const doc = await post(api, root + '/documents', upload(exact))
    const scope = { mode: 'strict', references: [{ document: doc.id, version: 1 }] }
    for (const question of ['PAY_404', 'PAY_888']) {
      const chat = await post(api, root + '/questions/selected', { question, scope })
      expect(chat.answer).toContain('覆盖不足')
      expect(chat.answer.includes(exact)).toBe(question === 'PAY_404')
      const history = await (await api.get(root + '/conversations/' + chat.id)).json()
      expect(history.answer).toEqual(chat.answer)
    }
    const release = await post(api, root + '/questions/selected', { question: '已经上线了吗？', scope })
    expect(release.answer).toContain('部署状态未知')
    expect(release.answer).toContain('覆盖不足')
    for (const q of ['/v1/pay', 'PAY_404', 'PaymentRouter', '渠道冻结',
      'Which API handles GET /v1/pay?', '查 https://billing.invalid/v1/pay?x=1', '错误码 PAY_404 如何处理？',
      'what is PaymentRouter for?']) {
      const result = await search(api, root, q)
      expect(result.keywordNotice).toContain('覆盖不足')
      expect(result.hits.map(h => h.passage)).toEqual([exact])
      const original = await api.get(result.hits[0].href)
      expect(original.status()).toBe(200)
      expect(await original.text()).toContain(exact)
    }
    await post(api, root + '/documents', upload('生产环境使用 connectTimeoutMillis。'))
    await post(api, root + '/documents', upload('生产环境使用 connectTimeout。'))
    expect((await search(api, root, 'HTTP 参数 connectTimeout')).hits.map(h => h.passage)).toEqual(['生产环境使用 connectTimeout。'])
    expect((await search(api, root, '什么是支付渠道冻结？')).hits.length).toBeGreaterThan(0)
  } finally {
    await api.dispose()
    await stop(app)
  }
})

test('历史工具收到 GitLab 超时后不再请求关键词服务', async ({ playwright }, info) => {
  const git = process.env.TOOL_TEST_GITLAB ?? 'http://127.0.0.1:18173'
  const state = git + '/source-state?user=9929&repo=timeout&mode=update'
  const api = await playwright.request.newContext({ baseURL })
  let searches = 0, status = 503
  const index = createServer((req, res) => {
    if (req.url.endsWith('/_search')) searches++
    res.writeHead(status).end()
  })
  await new Promise(resolve => index.listen(19331, '127.0.0.1', resolve))
  const app = server(info, { DELIVERY_GITLAB_URL: git })
  try {
    const root = await open(api)
    await post(api, root + '/documents', upload('PAY_404 缺少订单号。'))
    await post(api, '/api/gitlab/token', { token: 'pat-9929' })
    await post(api, root + '/repositories', { repositoryIds: [21] })
    await post(api, root + '/sync', {})
    const chat = await post(api, root + '/questions', { question: 'PAY_404 是什么意思？' })
    const read = () => api.post(root + '/questions/tools/history', { data: { conversation: chat.id, consent: true } })
    searches = 0
    expect((await read()).status()).toBe(200)
    expect(searches).toBeGreaterThan(0)
    status = 504
    expect((await read()).status()).toBe(504)
    status = 503
    expect((await api.post(state)).ok()).toBe(true)
    searches = 0
    const response = await read()
    expect(searches).toBe(0)
    expect(response.status()).toBe(504)
  } finally {
    await api.delete(state)
    await api.dispose()
    await stop(app)
    index.close()
  }
})

import { localQueue } from './brief-rocketmq.mjs'
import { readFileSync } from 'node:fs'
import { elastic } from './30-elastic.mjs'

const { broker, namesrv } = localQueue(19340)

// Opt-in standalone suite. The broker ports are also used by the separate brief tests.
if (process.env.KEYWORD_ES_HOME) test('真实索引按可见版本投递关键词，落后时不依赖旧候选', async ({ playwright }, info) => {
  test.setTimeout(160000)
  const api = await playwright.request.newContext({ baseURL })
  const es = await playwright.request.newContext({ baseURL: endpoint })
  const shutdown = elastic(info)
  const viewer = await playwright.request.newContext({ baseURL })
  const redis = startRedis(19332)
  let queue, app
  try {
    await expect.poll(async () => es.get('/').then(r => r.json()).then(body => body.cluster_name).catch(() => null),
      { timeout: 60000 }).toBe('keyword-' + process.pid)
    app = server(info, { BRIEF_NAMESRV: namesrv, BRIEF_TOPIC: 'BriefTest', BRIEF_GROUP: 'BriefTestConsumer' })
    const root = await open(api)
    const v1 = '发票退回请查 /v1/pay、PAY_404、PaymentRouter。'
    const doc = await post(api, root + '/documents', upload(v1))
    expect((await search(api, root, 'PAY_404')).keywordNotice).toContain('覆盖不足')
    queue = broker(info)
    await expect.poll(() => readFileSync(info.outputPath('broker.log'), 'utf8'), { timeout: 22000 }).toContain('RocketMQ ready')
    const online = async q => (await search(api, root, q)).keywordNotice
    await expect.poll(() => online('PAY_404'), { timeout: 40000 }).toBe('')
    const stats = async () => (await (await es.get('/workbench-keyword-v1/_stats/search')).json())._all.total.search.query_total
    const count = await stats()
    for (const q of ['/v1/pay', 'PAY_404', 'PaymentRouter', '发票退回']) {
      const result = await search(api, root, q)
      expect(result.keywordNotice).toBe('')
      expect(result.hits.map(h => h.passage)).toEqual([v1])
    }
    expect(await stats()).toBeGreaterThanOrEqual(count + 4)
    await open(viewer)
    const { account } = await (await viewer.get('/api/account-session')).json()
    await post(api, root + '/members', { account })
    await post(viewer, root + '/accept', {})
    const href = (await search(viewer, root, 'PAY_404')).hits[0].href
    expect((await api.delete(root + '/members/' + account)).ok()).toBe(true)
    expect((await viewer.get(href)).status()).toBe(404)
    expect((await viewer.get(root + '/search?q=PAY_404')).status()).toBe(404)
    const v2 = '订单已锁定 PAY_405。'
    await post(api, root + '/documents/' + doc.id + '/versions', upload(v2))
    expect((await search(api, root, 'PAY_404')).hits).toEqual([])
    await expect.poll(() => online('PAY_405'), { timeout: 25000 }).toBe('')
    expect((await search(api, root, 'PAY_405')).hits.map(h => h.passage)).toEqual([v2])
    const scope = { mode: 'strict', references: [{ document: doc.id, version: 1 }] }
    const selected = await post(api, root + '/questions/selected', { question: 'PAY_404 原文写了什么？', scope })
    expect(selected.answer).toContain('PAY_404')
    expect(JSON.stringify(selected)).not.toContain('PAY_405')
    const active = async () => (await (await es.post('/workbench-keyword-v1/_count',
      { data: { query: { exists: { field: 'signature' } } } })).json()).count
    // Simulate a lost index on the test's own cluster. A rebuild must republish historical versions too.
    const removed = await es.post('/workbench-keyword-v1/_delete_by_query?refresh=true',
      { data: { query: { match_all: {} } } })
    expect((await removed.json()).deleted).toBe(2)
    expect(await online('PAY_405')).toContain('覆盖不足')
    await post(api, root + '/index/rebuild', {})
    await expect.poll(active, { timeout: 24000 }).toBe(2)
    expect(await online('PAY_405')).toBe('')
    const command = await api.delete(root + '/documents/' + doc.id, { headers: { 'X-Confirm-Version': '2' } })
    expect(command.status()).toBe(204)
    expect(await search(api, root, 'PAY_405')).toMatchObject({ readable: 0, matched: 0, hits: [] })
    expect((await api.get(href)).status()).toBe(404)
    await expect.poll(active, { timeout: 24000 }).toBe(0)
    queue.stdin.write('D')
    await expect.poll(() => readFileSync(info.outputPath('broker.log'), 'utf8'), { timeout: 18000 }).toContain('Duplicate acknowledged')
    const envelope = JSON.parse(readFileSync(info.outputPath('envelope.json'), 'utf8'))
    expect(envelope).toEqual({ eventId: expect.any(String), type: 'KeywordChanged', contract: 1,
      document: doc.id, version: 1, generation: 1, occurredAt: expect.any(Number), traceId: expect.any(String) })
    expect(await active()).toBe(0)
    await sameCode(api, root, true)
  } finally {
    if (app) await stop(app)
    if (queue) await stop(queue)
    shutdown()
    await stop(redis)
    await viewer.dispose()
    await api.dispose()
    await es.dispose()
  }
})

test('确认版本后删除或撤回，重复操作、跨账号和跨项目均拒绝，旧原文与会话停止返回', async ({ playwright, browser }, info) => {
  const app = server(info)
  const redis = startRedis(19332)
  const api = await playwright.request.newContext({ baseURL })
  const viewer = await playwright.request.newContext({ baseURL })
  const session = await browser.newContext({ baseURL })
  const confirm = number => ({ headers: { 'X-Confirm-Version': String(number) } })
  try {
    const root = await open(api)
    const other = await open(viewer)
    await session.addCookies((await viewer.storageState()).cookies)
    const { account } = await (await viewer.get('/api/account-session')).json()
    await post(api, root + '/members', { account })
    await post(viewer, root + '/accept', {})
    const text = '正式环境支付失败后最多重试 3 次。'
    const doc = await post(api, root + '/documents', upload(text))
    const path = '/documents/' + doc.id
    const version = root + path + '/versions/1'
    const link = (await search(viewer, root, '支付失败')).hits[0].href
    const scope = { mode: 'strict', references: [{ document: doc.id, version: 1 }] }
    const chat = await post(viewer, root + '/questions/selected', { question: '正式环境支付失败后最多重试几次？', scope })
    expect(chat.answer).toContain('3 次')
    expect((await viewer.delete(root + path, confirm(1))).status()).toBe(403)
    expect((await viewer.delete(other + path, confirm(1))).status()).toBe(404)
    expect((await api.delete(root + path)).status()).toBe(400)
    await post(api, root + path + '/versions', upload('修改为 4 次。'))
    expect((await api.delete(root + path, confirm(1))).status()).toBe(409)
    const page = await session.newPage()
    await page.goto('/workbench/p/' + root.split('/').at(-1) + '?view=library')
    await page.getByRole('button', { name: '版本记录' }).click()
    await page.getByRole('button', { name: '查看 V1 原文' }).click()
    await expect(page.getByRole('dialog')).toContainText(text)
    expect((await api.delete(root + path, confirm(2))).status()).toBe(204)
    const titles = await (await viewer.get(root + '/conversations?history=true')).json()
    expect(titles.find(row => row.id === chat.id).question).toBe('所选资料不可读')
    await expect(page.getByText(text)).toHaveCount(0, { timeout: 10000 })
    await expect(page.getByText(/支付接口.md/)).toHaveCount(0, { timeout: 10000 })
    expect((await api.delete(root + path, confirm(2))).status()).toBe(404)
    for (const url of [version, link, root + '/conversations/' + chat.id, root + '/conversations/' + chat.id + '/evidence/0'])
      expect((await viewer.get(url)).status(), url).toBe(404)
    expect(await search(viewer, root, '支付失败')).toMatchObject({ readable: 0, matched: 0, hits: [] })
    const file = { name: '个人共享.md', mimeType: 'text/markdown', buffer: Buffer.from('SHARED_CODE 需要核验。') }
    const response = await api.post('/api/manuals', { multipart: { file } })
    expect(response.status()).toBe(201)
    const manual = (await response.json()).id
    await expect.poll(async () => (await (await api.get('/api/manuals/' + manual)).json()).latestAvailableVersion?.number,
      { timeout: 10000 }).toBe(1)
    const shared = await post(api, root + '/shares', { manual, version: 1 })
    const sharedPath = '/shares/' + shared.id + '/versions/1'
    const sharedLink = (await search(viewer, root, 'SHARED_CODE')).hits[0].href
    expect((await viewer.delete(root + sharedPath, confirm(1))).status()).toBe(404)
    expect((await viewer.delete(other + sharedPath, confirm(1))).status()).toBe(404)
    expect((await api.delete(root + sharedPath, { headers: { ...confirm(1).headers, 'X-Session-Generation': 'old' } })).status()).toBe(409)
    expect((await api.delete(root + sharedPath, confirm(1))).status()).toBe(204)
    expect((await api.delete(root + sharedPath, confirm(1))).status()).toBe(404)
    expect((await viewer.get(sharedLink)).status()).toBe(404)
    expect(await search(viewer, root, 'SHARED_CODE')).toMatchObject({ readable: 0, matched: 0, hits: [] })
    expect(await (await viewer.get(root + '/documents')).json()).toEqual([])
    expect((await api.get('/api/manuals/' + manual)).status()).toBe(200)
  } finally {
    await session.close()
    await stop(app)
    await stop(redis)
    await api.dispose()
    await viewer.dispose()
  }
})
