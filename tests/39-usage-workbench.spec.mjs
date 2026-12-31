import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { startApp, stop } from './runtime-app.mjs'
import { startRedis } from './redis-server.mjs'

async function post(api, path, data = {}) {
  const response = await api.post(path, { data })
  expect(response.status(), await response.text()).toBe(200)
  return response.json()
}

const base = 'http://127.0.0.1:18639'
const usage = base + '/api/workbench/usage'
const gitlab = process.env.USAGE_TEST_GITLAB ? 'http://127.0.0.1:18641' : 'http://127.0.0.1:18173'
const create = api => post(api, base + '/api/accounts', { account: 'usage-' + randomUUID(), password: 'synthetic-only' })
async function read(api, query = '') {
  const result = await api.get(usage + query)
  expect(result.status(), await result.text()).toBe(200)
  expect(result.headers()['cache-control']).toContain('no-store')
  return result.json()
}

test('个人用量按实际外发统计，超时、未知费用与已知估算分别列出', async ({ page, request: other }, info) => {
  test.setTimeout(100000)
  const received = []
  const provider = createServer(async (req, res) => {
    let body = ''
    for await (const data of req) body += data
    const input = JSON.parse(JSON.parse(body).messages[1].content)
    received.push(input)
    if (input.task === 'delivery-implementation') {
      const content = JSON.stringify(Object.fromEntries(input.requirements.map(r => [r, {
        status: '符合', path: 'payments/Retry.java', quote: 'return retries < 5;',
      }])))
      return res.end(JSON.stringify({ choices: [{ message: { content } }], usage: { total_tokens: 37 } }))
    }
    if (input.question.includes('超时')) return
    if (input.task) {
      if (received.filter(r => r.task).length === 1) {
        res.writeHead(503)
        return res.end()
      }
      return res.end(JSON.stringify({ choices: [{ message: {
        content: JSON.stringify({ topic: '值班', scope: '', intent: 'decision' }),
      } }], usage: { total_tokens: 30 } }))
    }
    const item = input.passages[0]
    const lines = [{ items: ['重试'] },
      { item: '重试', manualId: item.manualId, position: item.position, offset: item.offset, quote: '重试 3 次' },
      { done: true }].map(line => JSON.stringify(line)).join('\n')
    const packet = { choices: [{ delta: { content: lines }, finish_reason: 'stop' }], usage: { total_tokens: 42 } }
    if (input.question.includes('不报告')) delete packet.usage
    if (input.question.includes('无效用量')) packet.usage.total_tokens = '0'
    res.end('data: ' + JSON.stringify(packet) + '\n\ndata: [DONE]\n\n')
  })
  provider.listen(0, '127.0.0.1')
  await once(provider, 'listening')
  const url = 'http://127.0.0.1:' + provider.address().port + '/model'
  const redis = startRedis(18640)
  const app = startApp(18639, 18640, {
    DELIVERY_GITLAB_URL: gitlab, MANUAL_MODEL_URL: url,
    MANUAL_MODEL_GRANTS: url + '|test-model|personal|manual|3;' + url + '|test-model|projects|question,code|2',
    MANUAL_MODEL_TIMEOUT: '1500', DELIVERY_MODEL_LIMIT: '30',
  })
  const api = page.request
  try {
    await expect.poll(async () => (await api.get(base + '/projects.html').catch(() => null))?.status(), { timeout: 30000 }).toBe(200)
    expect((await api.get(usage)).status()).toBe(401)
    const user = await create(api)
    await create(other)
    const upload = await api.post(base + '/api/manuals', { multipart: { file: {
      name: '重试.md', mimeType: 'text/markdown', buffer: Buffer.from('支付回调最多重试 3 次。'),
    } } })
    const { id } = await upload.json()
    await expect.poll(async () => (await (await api.get(base + '/api/manuals/' + id)).json()).latestAvailableVersion?.number).toBe(1)
    const ask = async question => {
      const result = await api.post(base + '/api/questions', { data: { question, manualIds: [id] } })
      expect(result.status()).toBe(200)
      return (await result.text()).trim().split('\n').map(s => JSON.parse(s))
    }
    const success = await ask('支付回调最多重试几次？')
    expect(success.at(-1).type).toBe('complete')
    expect((await ask('支付超时')).at(-1).type).toBe('error')
    expect((await ask('Token=example')).at(-1).type).toBe('error')
    expect(received).toHaveLength(2)
    const report = await read(api)
    expect(report.totals).toMatchObject({ calls: 2, failures: 1, retries: 0, timeouts: 1, possiblyBilled: 1,
      tokens: 42, costMicros: 126, unknownTokens: 1, unknownCosts: 1 })
    expect(JSON.stringify(report)).not.toMatch(/支付|重试几次|Token=example|promptId|endpointId|test-only/)
    expect((await read(other, '?account=' + user.account)).totals.calls).toBe(0)
    expect((await read(api, '?until=2000-01-01T00:00:00Z')).totals.calls).toBe(0)

    const project = await post(other, base + '/api/projects', { name: '受限排班' })
    const root = base + '/api/projects/' + project.id
    await post(other, root + '/members', { account: user.account })
    await post(api, root + '/accept')
    const shared = await post(other, root + '/documents', { filename: '排班.md', text: '值班安排在周六。' })
    await post(other, root + '/repository', { repository: 'team/collab' })
    await post(other, root + '/connection', { token: 'full-' + randomUUID().slice(0, 8) })
    await post(api, root + '/connection', { token: 'full-' + randomUUID().slice(0, 8) })
    const chat = await post(api, root + '/questions', { question: '值班安排是什么？' })
    expect(chat.run.calls).toBe(2)
    expect(received).toHaveLength(4)
    const byProject = await read(api, '?group=project')
    expect(byProject.totals).toMatchObject({ calls: 4, failures: 2, retries: 1, timeouts: 1, tokens: 72,
      unknownTokens: 2, unknownCosts: 2, costMicros: 186 })
    expect(byProject.groups.find(g => g.key === project.id)).toMatchObject({
      label: '受限排班', totals: { calls: 2, failures: 1, retries: 1, costMicros: 60, unknownCosts: 1 },
    })
    const sessions = await read(api, '?group=conversation')
    expect(sessions.groups.map(g => g.key)).toContain(chat.id)
    expect(sessions.groups.find(g => g.key === success[0].conversationId).totals.calls).toBe(1)
    expect((await read(api, '?group=model')).groups).toMatchObject([{ key: 'test-model', totals: { calls: 4 } }])
    expect((await read(api, '?group=user')).groups).toMatchObject([{ key: user.account, totals: { calls: 4 } }])
    expect((await read(other)).totals.calls).toBe(0)
    expect((await api.get(usage + '?group=owner')).status()).toBe(400)
    expect((await api.get(usage + '?from=2026-01-02T00:00:00Z&until=2026-01-01T00:00:00Z')).status()).toBe(400)
    await page.goto(base + '/workbench/')
    const show = page.getByRole('button', { name: '个人用量' })
    await show.click({ timeout: 8000 })
    const modal = page.getByRole('dialog', { name: '个人用量' })
    await expect(modal).toContainText('可能计费 2 次')
    await expect(modal).toContainText('186 微美元')
    await expect(modal).toContainText('2 次未知')
    const grouping = modal.getByLabel('汇总方式')
    await grouping.selectOption('project')
    await expect(modal).toContainText('受限排班')
    await page.screenshot({ path: info.outputPath('usage.png') })
    await modal.getByLabel('开始日期').fill('2099-01-01')
    await expect(modal).toContainText('这段时间没有调用或缓存复用')
    await modal.getByLabel('开始日期').fill('')
    await expect(modal).toContainText('受限排班')
    const next = await post(api, root + '/questions', { question: '还有别的值班安排吗？', conversationId: chat.id })
    expect(next.previousId).toBe(chat.id)
    expect(next.run.calls).toBe(1)
    const continued = await read(api, '?group=conversation')
    expect(continued.groups.find(g => g.key === chat.id).totals.calls).toBe(3)
    expect(JSON.stringify(continued)).not.toContain(next.id)
    expect((await other.delete(root + '/documents/' + shared.id, { headers: { 'X-Confirm-Version': '1' } })).status()).toBe(204)
    expect(JSON.stringify(await read(api, '?group=conversation'))).not.toContain(chat.id)
    expect((await other.delete(root + '/members/' + user.account)).status()).toBe(200)
    await expect(page.getByText('受限排班')).toHaveCount(0)
    for (const group of ['project', 'conversation', 'task']) {
      const result = await read(api, '?group=' + group)
      expect(JSON.stringify(result)).not.toContain(project.id)
      expect(JSON.stringify(result)).not.toContain('受限排班')
      expect(JSON.stringify(result)).not.toContain(chat.id)
    }

    const delivery = await post(api, base + '/api/projects', { name: '交付' })
    const tasks = base + '/api/projects/' + delivery.id
    const repo = 'delivery/usage-' + randomUUID().replaceAll('-', '')
    await post(api, tasks + '/repository', { repository: repo })
    await post(api, tasks + '/connection', { token: 'full-' + repo })
    expect((await api.post(gitlab + '/delivery-stage', { params: { repo, stage: 'passed' } })).ok()).toBe(true)
    const task = await post(api, tasks + '/tasks', { issue: 17, mr: 8, environment: 'production' })
    const sent = received.length
    expect(sent).toBe(6)
    expect((await api.get(tasks + '/tasks/' + task.id)).status()).toBe(200)
    expect(received).toHaveLength(sent)
    const byTask = await read(api, '?group=task')
    expect(byTask.groups.find(g => g.key === task.id)).toMatchObject({ totals: {
      calls: 1, tokens: 37, costMicros: 74, cacheHits: 1,
    } })
    expect(byTask.totals.calls).toBe(sent)
    expect((await api.delete(tasks + '/connection')).ok()).toBe(true)
    const inaccessible = await read(api, '?group=task')
    expect(inaccessible.totals.calls).toBe(sent)
    expect(JSON.stringify(inaccessible)).not.toContain(task.id)
    const slow = await ask('支付超时')
    const retry = await api.post(base + '/api/questions', { data: {
      question: '支付超时', manualIds: [id], conversationId: slow[0].conversationId, retryOf: slow[0].turnId,
    } })
    expect(retry.status(), await retry.text()).toBe(200)
    const separated = await read(api, '?group=conversation')
    expect(separated.groups.find(g => g.key === slow[0].conversationId).totals).toMatchObject({
      calls: 2, retries: 1, timeouts: 2, unknownCosts: 2, unknownTokens: 2, tokens: null, costMicros: null,
    })
    expect((await api.delete(base + '/api/conversations/' + slow[0].conversationId)).ok()).toBe(true)
    const afterDelete = await read(api, '?group=conversation')
    expect(JSON.stringify(afterDelete)).not.toContain(slow[0].conversationId)
    expect(afterDelete.totals.calls).toBe(received.length)
    for (const question of ['不报告用量的支付重试', '无效用量的支付重试']) {
      const unknown = await ask(question)
      expect(unknown.at(-1).type).toBe('complete')
      const report = await read(api, '?group=conversation')
      expect(report.groups.find(g => g.key === unknown[0].conversationId).totals).toMatchObject({
        calls: 1, failures: 0, unknownCosts: 1, unknownTokens: 1, tokens: null, costMicros: null,
      })
      expect(report.totals.calls).toBe(received.length)
    }
    await page.reload()
    await show.click()
    await grouping.selectOption('project')
    await expect(modal).toContainText('交付')
    await create(api)
    await expect(modal).toHaveCount(0)
    await show.click()
    await expect(modal).toContainText('这段时间没有调用或缓存复用')
    await expect(modal).not.toContainText('交付')
  } finally {
    provider.closeAllConnections()
    provider.close()
    await stop(app)
    await stop(redis)
  }
})
