import { test, expect } from '@playwright/test'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { localQueue } from './brief-rocketmq.mjs'
import { startApp, stop } from './runtime-app.mjs'

const jobs = '/api/workbench/jobs'
const inbox = '/api/workbench/notifications'
const todos = '/api/workbench/todos'
const jar = process.env.MANUAL_TEST_JAR || 'target/manual-workspace-0.1.0.jar'
const sha256 = () => createHash('sha256').update(readFileSync(jar)).digest('hex')
async function json(response) {
  expect(response.ok(), response.url() + ' ' + response.status()).toBeTruthy()
  return response.json()
}
const post = (api, path, data = {}) => api.post(path, { data }).then(json)
const get = (api, path) => api.get(path).then(json)
const user = () => ({ account: 'accept-' + randomUUID(), password: 'synthetic-only' })
const button = (page, name) => page.getByRole('button', { name, exact: true })

async function enqueue(page) {
  const api = page.request
  const { id } = await api.post('/api/manuals', {
    multipart: { file: { name: '值班.md', mimeType: 'text/markdown', buffer: Buffer.from('值班安排') } },
  }).then(json)
  await expect.poll(async () => (await get(api, '/api/manuals/' + id)).versions[0].status,
    { timeout: 10000 }).toBe('READY')
  await page.goto('/workbench/?view=library')
  await page.getByRole('checkbox', { name: '选择 值班.md V1' }).check()
  const submitted = page.waitForResponse(r => r.url().endsWith(jobs + '/documents') && r.request().method() === 'POST')
  await button(page, '批量处理（1）').click({ timeout: 8000 })
  const { jobId } = await submitted.then(json)
  await expect(page.getByText(jobId.slice(0, 8), { exact: false })).toBeVisible()
  return jobId
}

test('停派期间保留职责、消息和任务，回退再切回后按原事件恢复，撤权不复活', async ({ browser }, info) => {
  test.skip(!process.env.BRIEF_ROCKETMQ_HOME, '需要本地 RocketMQ')
  test.setTimeout(180000)
  const { namesrv, broker } = localQueue(27570)
  const key = randomUUID(), account = user()
  const context = await browser.newContext({ baseURL: 'http://127.0.0.1:27576', viewport: { width: 390, height: 844 } })
  const api = context.request
  const diagnostics = () => api.get('/api/diagnostics/events', { headers: { 'X-Diagnostic-Key': key } }).then(json)
  const pg = process.env.ACCEPTANCE_57_PG === 'true'
  const evidence = { sha256: sha256(), database: pg ? 'postgres' : 'h2' }
  let app
  async function boot(enabled, paused) {
    if (app) await stop(app)
    app = startApp(27576, 18174, {
      SERVER_ADDRESS: '127.0.0.1', WORKBENCH_ENABLED: String(enabled), BRIEF_DISPATCH_PAUSED: String(paused),
      BRIEF_NAMESRV: namesrv, BRIEF_TOPIC: 'BriefTest', BRIEF_GROUP: 'BriefTestConsumer',
      DELIVERY_JDBC_URL: pg ? 'jdbc:postgresql://127.0.0.1:27578/postgres'
        : 'jdbc:h2:file:' + info.outputPath('recovery').replaceAll('\\', '/') + ';MODE=PostgreSQL;WRITE_DELAY=0;LOCK_TIMEOUT=15000',
      DELIVERY_DB_USER: pg ? 'semantic31' : '', DELIVERY_DB_PASSWORD: pg ? process.env.ACCEPTANCE_57_PASSWORD : '',
      DELIVERY_REDIS_URL: 'redis://127.0.0.1:18174/14', DELIVERY_SYNC_PERIOD_MS: '600000',
      DELIVERY_INCREMENTAL_PERIOD_MS: '600000', MANUAL_MODEL_OPS_KEY: key, WORKBENCH_REPLAY_KEY: '',
      JAVA_TOOL_OPTIONS: '"-Duser.home=' + info.outputDir + '" -XX:ActiveProcessorCount=2 -XX:TieredStopAtLevel=1',
      LOGGING_FILE_NAME: info.outputPath('app.log'),
    })
    await expect.poll(async () => (await api.get('/projects.html').catch(() => null))?.status(),
      { timeout: 30000 }).toBe(200)
  }
  const queue = broker(info)
  try {
    await expect.poll(() => readFileSync(info.outputPath('broker.log'), 'utf8'),
      { timeout: 30000 }).toContain('RocketMQ ready')
    await boot(true, true)
    await post(api, '/api/accounts', account)
    const { id } = await post(api, '/api/projects', { name: '回切演练' })
    const root = '/api/projects/' + id
    await post(api, '/api/gitlab/token', { token: 'pat-4301' })
    await post(api, root + '/repositories', { repositoryIds: [21] })
    await post(api, root + '/sync')
    const page = await context.newPage()
    const jobId = await enqueue(page)
    await page.close()
    // Keep the broker healthy for several 500 ms dispatch cycles.
    await delay(2000)
    const before = evidence.committed = await diagnostics()
    expect(before).toMatchObject({ pending: 3, awaitingConsumer: 0, deadLetters: 0, sendExhausted: 0 })
    expect(before.items.map(i => i.type).sort()).toEqual(['BatchRequested', 'GitLabDutyChanged', 'WorkbenchNotice'])
    expect(before.items.every(i => i.sendAttempts === 0 && i.traceId && i.eventId)).toBe(true)
    expect(before.items.find(i => i.type === 'BatchRequested').jobId).toBe(jobId)
    expect((await get(api, inbox)).unread).toBe(0)
    expect((await get(api, todos)).count).toBe(0)
    expect(await get(api, jobs + '/documents')).toMatchObject([{ id: jobId, state: 'queued' }])

    await boot(false, true)
    const fallback = await api.get('/workbench/p/' + id, { maxRedirects: 0 })
    expect(fallback.status()).toBe(302)
    expect(fallback.headers().location).toBe('/projects.html')
    await post(api, '/api/account-session', account)
    const rollback = evidence.rollback = await diagnostics()
    expect(rollback.pending).toBe(3)
    expect(rollback.items.every(i => i.sendAttempts === 0)).toBe(true)
    const ids = report => report.items.map(i => i.eventId).sort()
    expect(ids(rollback)).toEqual(ids(before))

    const started = performance.now()
    await boot(true, false)
    await post(api, '/api/account-session', account)
    await expect.poll(async () => {
      const report = await diagnostics()
      return report.items.map(i => i.phase).sort()
    }, { timeout: 45000 }).toEqual(['delivered', 'delivered', 'done'])
    const after = evidence.consumed = await diagnostics()
    expect(after).toMatchObject({ pending: 0, awaitingConsumer: 0, waiting: 0, running: 0,
      expiredLeases: 0, sendExhausted: 0, deadLetters: 0 })
    for (const { eventId, traceId, type, jobId } of before.items) {
      expect(after.items.find(i => i.eventId === eventId)).toMatchObject({ traceId, type, jobId })
    }
    const notice = before.items.find(i => i.type === 'WorkbenchNotice')
    expect(await get(api, inbox)).toMatchObject({ unread: 1, items: [{ ids: [notice.eventId] }] })
    expect((await get(api, todos)).count).toBe(1)
    const results = (await get(api, jobs)).filter(row => row.id === jobId)
    expect(results).toMatchObject([{ state: 'success', items: [{ state: 'success' }] }])
    const reopened = await context.newPage()
    await reopened.goto('/workbench/?view=library')
    await button(reopened, '任务中心').click()
    const center = reopened.getByRole('dialog', { name: '任务中心' })
    await expect(center.getByRole('article').filter({ hasText: jobId.slice(0, 8) })).toContainText('值班.md')
    evidence.visible = { jobId, state: results[0].state, noticeId: notice.eventId, todos: 1,
      restartToVisibleMs: Math.round(performance.now() - started) }
    await center.screenshot({ path: info.outputPath('recovered.png') })
    await reopened.close()
    await post(api, inbox + '/read', { ids: [notice.eventId] })
    expect((await api.delete('/api/gitlab')).ok()).toBe(true)
    await boot(true, false)
    await post(api, '/api/account-session', account)
    expect((await get(api, todos)).count).toBe(0)
    expect((await get(api, inbox)).items).toEqual([])
    evidence.revoked = await diagnostics()
    expect(ids(evidence.revoked)).toEqual(ids(before))
  } finally {
    writeFileSync(info.outputPath('recovery.json'), JSON.stringify(evidence, null, 2))
    await context.close()
    if (app) await stop(app)
    await stop(queue)
  }
})

async function measure(api) {
  const paths = {
    search: () => post(api, '/api/workbench/search', { query: '支付重试' }),
    projects: () => get(api, '/api/projects'),
    messages: () => get(api, inbox),
    jobs: () => get(api, jobs),
  }
  const samples = {}
  for (const [name, request] of Object.entries(paths)) {
    const ms = []
    for (let i = 0; i <= 20; i++) {
      const start = performance.now()
      await request()
      ms.push(Math.round((performance.now() - start) * 10) / 10)
    }
    const sorted = ms.slice(1).sort((a, b) => a - b)
    samples[name] = { firstMs: ms[0], warmMs: ms.slice(1), p50: sorted[9], p95: sorted[18] }
  }
  return samples
}

test('窄屏连续处理交付与严格问答，旧报告不授予资格，快捷键不丢输入', async ({ page }, info) => {
  test.setTimeout(90000)
  const api = page.request
  await page.setViewportSize({ width: 390, height: 844 })
  await post(api, '/api/accounts', user())
  const create = async name => '/api/projects/' + (await post(api, '/api/projects', { name })).id
  const delivery = await create('值班交付')
  const project = await create('支付 A')
  const doc = await post(api, project + '/documents', { filename: '支付重试.md', text: '支付失败后最多重试 3 次。' })
  const repo = 'delivery/acceptance-' + randomUUID().replaceAll('-', '')
  await post(api, delivery + '/repository', { repository: repo })
  await post(api, delivery + '/connection', { token: 'full-' + repo })
  const stage = async stage => expect((await api.post('http://127.0.0.1:18173/delivery-stage',
    { params: { repo, stage } })).ok()).toBe(true)
  await stage('failed')
  const task = await post(api, delivery + '/tasks', { issue: 17, mr: 8, environment: 'production' })
  const url = delivery + '/tasks/' + task.id
  const actions = url.replace('/api/', '/api/workbench/')
  await page.goto('/workbench/')
  const bell = button(page, '消息中心')
  await bell.press('Enter')
  const messages = page.getByRole('dialog', { name: '消息中心' })
  await messages.getByRole('button', { name: /交付测试失败/ }).press('Enter')
  await expect(page.getByRole('dialog', { name: '任务摘要' })).toContainText(task.id.slice(0, 8))
  await button(page, '查看完整报告').press('Enter')
  const report = page.getByRole('dialog', { name: '完整报告' })
  await expect(report).toContainText('报告 v1')
  await stage('conflict')
  const old = { responsibilityVersion: task.responsibilityVersion, revision: 1, sha: task.snapshots[0].sha }
  for (const action of ['/read', '/complete']) {
    expect((await api.post(actions + action, { data: old })).status()).toBe(409)
  }
  expect(await get(api, url)).toMatchObject({ read: false, completed: false })
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await expect(bell).toBeFocused()
  await page.keyboard.press('Control+k')
  const search = page.getByRole('dialog', { name: '全局搜索' })
  const input = search.getByRole('searchbox')
  await expect(input).toBeFocused()
  const start = performance.now()
  await input.fill('支付重试')
  const source = search.getByRole('checkbox', { name: /支付重试.md.*V1/ })
  await expect(source).toBeVisible({ timeout: 10000 })
  const toResultMs = Math.round(performance.now() - start)
  await source.press('Space')
  await button(search, '新建问答').press('Enter')
  await expect(search.getByRole('region', { name: '确认选材' })).toContainText('支付 A')
  await button(search, '确认交给助手').press('Enter')
  const panel = page.getByRole('region', { name: '项目助手' })
  const draft = panel.getByLabel('向助手提问')
  await draft.fill('支付失败后最多重试几次？')
  await page.keyboard.press('Control+k')
  await expect(search).toHaveCount(0)
  await expect(draft).toBeFocused()
  await expect(draft).toHaveValue('支付失败后最多重试几次？')
  const sent = page.waitForRequest('**/questions/selected?background=true')
  await button(panel, '发送问题').press('Enter')
  expect((await sent).postDataJSON().scope).toMatchObject({
    mode: 'strict', references: [{ document: doc.id, version: 1 }],
  })
  const chat = panel.getByRole('article', { name: '当前会话' })
  await chat.getByRole('button', { name: /支付重试.md.*v1/ }).first().press('Enter', { timeout: 15000 })
  await expect(page.getByRole('dialog', { name: '原文及批准记录' })).toContainText('3 次')
  await page.screenshot({ path: info.outputPath('source.png') })
  const timings = { sha256: sha256(), toResultMs, concurrency: 1, samples: await measure(api) }
  writeFileSync(info.outputPath('latency.json'), JSON.stringify(timings, null, 2))
})
