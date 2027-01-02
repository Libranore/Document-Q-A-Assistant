import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { startApp, stop } from './runtime-app.mjs'

// These cases hold GitLab requests between confirmation and publication.
// Keep the explicit sync in project(), but isolate the evidence snapshot from
// the shared app's three-second background sync. Ticket 47 tests actual changes.
const port = 27525
const baseURL = 'http://127.0.0.1:' + port
test.use({ baseURL })
let app
test.beforeAll(async ({ playwright }) => {
  app = startApp(port, 18174, {
    SERVER_ADDRESS: '127.0.0.1', DELIVERY_REDIS_URL: 'redis://127.0.0.1:18174/12',
    DELIVERY_SYNC_PERIOD_MS: '3600000', DELIVERY_INCREMENTAL_PERIOD_MS: '3600000',
  })
  const api = await playwright.request.newContext({ baseURL })
  try {
    await expect.poll(async () => (await api.get('/projects.html').catch(() => null))?.status(),
      { timeout: 25000 }).toBe(200)
  } finally {
    await api.dispose()
  }
})
test.afterAll(async () => { if (app) await stop(app) })

async function post(api, url, data) {
  const res = await api.post(url, { data })
  expect(res.status(), await res.text()).toBe(200)
  return res.json()
}

const scope = { repositoryId: 21, issue: 12, mr: 12 }
const question = '生产环境是否具备交付条件？'
const deep = { scope, question, depth: 'deep', confirmed: true }

async function project(api, token) {
  await post(api, '/api/accounts', { account: 'deep-' + randomUUID(), password: 'synthetic-only' })
  const root = '/api/projects/' + (await post(api, '/api/projects', { name: '查证支付' })).id
  await post(api, '/api/gitlab/token', { token })
  await post(api, root + '/repositories', { repositoryIds: [21] })
  await post(api, root + '/sync', {})
  return root
}

test('直接调用也要确认，快速不发模型请求', async ({ request: api }) => {
  const root = await project(api, 'pat-25001')
  const url = root + '/questions'
  for (const confirmed of [false, 'true', null])
    expect((await api.post(url, { data: { ...deep, confirmed } })).status()).toBe(428)
  expect(await (await api.get(root + '/conversations?history=true')).json()).toEqual([])
  const quick = await post(api, url, { scope, question, depth: 'quick' })
  expect(quick.run).toMatchObject({ status: 'complete', calls: 0 })
  expect(quick.answer).toContain('未核实')
})
const fixture = token => 'http://127.0.0.1:18173/deep?token=' + token
const reads = async (api, token) => (await (await api.get(fixture(token))).json()).reads
const target = { ...deep, scope: { ...scope, issue: 52, mr: 52 } }

test('深度查证不采信其他 MR 或依赖未满足的同名测试', async ({ request: api }) => {
  const token = 'pat-25010'
  const root = await project(api, token)
  for (const variant of ['mismatch', 'dependency']) {
    await api.put(fixture(token) + '&fixture=' + variant)
    await api.delete(fixture(token))
    const chat = await post(api, root + '/questions', target)
    expect(chat.answer).toContain('未核实')
    expect(chat.answer).not.toContain('测试通过')
    expect(await reads(api, token)).not.toContain('tests-' + 'c'.repeat(40))
    expect(chat.deliverySources.some(s => s.quote.includes('构建原文'))).toBe(false)
  }
})

test('同一场景第十三条测试与前面冲突时保留两方证据', async ({ request: api }) => {
  const token = 'pat-25011'
  const root = await project(api, token)
  await api.put(fixture(token) + '&fixture=conflict')
  await api.delete(fixture(token))
  const chat = await post(api, root + '/questions', target)
  const history = await (await api.get(root + '/conversations/' + chat.id)).json()
  for (const result of [chat, history]) {
    expect(result.answer).toContain('测试冲突')
    expect(result.answer).toContain('截断')
    const quotes = result.deliverySources.map(s => s.quote)
    expect(quotes.some(q => q.endsWith('pass'))).toBe(true)
    expect(quotes.some(q => q.endsWith('fail'))).toBe(true)
  }
})

test('确认后独立读取并行，等最新 SHA 后匹配测试，旧版不查', async ({ page }, info) => {
  const api = page.request
  const token = 'pat-25002'
  const root = await project(api, token)
  await api.put(fixture(token))
  await page.goto('/workbench/p/' + root.split('/').at(-1) + '?view=history')
  await page.getByLabel('问答仓库').selectOption('21')
  await page.getByText('限定查证范围').first().click()
  await page.getByLabel('MR 编号').fill('52')
  await page.getByLabel('票据编号').fill('52')
  await page.getByLabel('你的问题').fill(question)
  await page.getByRole('button', { name: '发送问题' }).click()
  await expect(page.getByRole('dialog')).toContainText('team/pay')
  await page.screenshot({ path: info.outputPath('confirm.png') })
  expect(await reads(api, token)).toEqual([])
  try {
    await page.getByRole('button', { name: '确认调查' }).click()
    await expect.poll(async () => (await reads(api, token)).sort()).toEqual(['issue', 'mr'])
  } finally {
    await api.delete(fixture(token))
  }
  const result = page.getByRole('article', { name: '当前会话' }).first()
  await expect(result).toContainText('c'.repeat(40), { timeout: 12000 })
  await expect(result).toContainText('测试通过')
  await expect(result).toContainText('部署未知')
  const calls = await reads(api, token)
  expect(calls.filter(s => s.startsWith('tests-'))).toEqual(['tests-' + 'c'.repeat(40)])
  expect(calls).not.toContain('/pipelines/1/jobs')
  await result.screenshot({ path: info.outputPath('result.png') })
})

test('停止后迟到的 MR 不再触发测试，重试需再次确认', async ({ request: api }) => {
  const token = 'pat-25003'
  const root = await project(api, token)
  await api.put(fixture(token))
  const started = await post(api, root + '/questions?background=true', target)
  const url = root + '/conversations/' + started.id
  try {
    await expect.poll(async () => (await reads(api, token)).sort()).toEqual(['issue', 'mr'])
    expect((await post(api, url + '/stop', {})).run).toMatchObject({ status: 'stopped', calls: 2 })
  } finally {
    await api.delete(fixture(token))
  }
  expect((await api.post(url + '/retry', { data: {} })).status()).toBe(428)
  const chat = await (await api.get(url)).json()
  expect(chat.run.status).toBe('stopped')
  expect(chat.deliverySources).toHaveLength(0)
  expect(await reads(api, token)).toHaveLength(2)
})

test('严格选材中长段保留版本差异和冲突，说明截断', async ({ request: api }) => {
  const root = await project(api, 'pat-25005')
  const page = count => ({ filename: '支付约定.md', text: '正式环境支付最多重试 ' + count + ' 次。' + '补充材料。'.repeat(480) })
  const { id } = await post(api, root + '/documents', page(3))
  await post(api, root + '/documents/' + id + '/versions', page(5))
  const scope = { mode: 'strict', references: [1, 2].map(version => ({ document: id, version })) }
  const reply = await post(api, root + '/questions/selected', { ...deep, scope, question: '正式环境支付最多重试几次？' })
  expect(reply.answer).toContain('冲突')
  expect(reply.answer).toContain('截断')
  expect(reply.answer).toContain('3 次')
  expect(reply.answer).toContain('5 次')
  expect(reply.answer.length).toBeLessThan(1400)
  expect(reply.citations.map(c => c.sha).sort()).toEqual(['v1', 'v2'])
  expect(reply.run.calls).toBe(0)
})

test('问题中的双编号保留，部分失败、超时、无限分页都停止调度', async ({ request: api }) => {
  for (const [token, expected, attempts] of [['pat-25004', '部分读取失败', 2], ['pat-25006', '超时', 2],
    ['pat-25007', '预算耗尽', 12]]) {
    const root = await project(api, token)
    await api.put(fixture(token))
    // Fail the MR while both independent reads are in flight. An immediate 503
    // can cancel the issue request before it reaches the fixture.
    const pending = post(api, root + '/questions', {
      ...deep, question: '#52 和 !52 ' + question, scope: { repositoryId: 21 },
    })
    try {
      await expect.poll(async () => (await reads(api, token)).sort()).toEqual(['issue', 'mr'])
    } finally {
      await api.delete(fixture(token))
    }
    const answer = await pending
    expect(answer.answer).toContain(expected)
    expect(answer.answer).toContain('未核实')
    expect(answer.run.calls).toBe(attempts)
    const calls = await reads(api, token)
    expect(calls).toHaveLength(attempts)
    expect(calls.join()).not.toContain('/jobs')
  }
})
