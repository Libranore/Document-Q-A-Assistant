import { test, expect } from '@playwright/test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { broker, namesrv } from './brief-rocketmq.mjs'
import { startRedis } from './redis-server.mjs'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { startApp, stop } from './runtime-app.mjs'

const root = '/api/workbench/briefs'
const activity = '/api/workbench/activity'
const port = 18528, redisPort = 18529
const baseURL = 'http://127.0.0.1:' + port
const login = () => ({ account: 'brief-' + randomUUID(), password: 'synthetic-only' })

function database(info) {
  const jar = resolve(process.env.MANUAL_TEST_JAR || 'target/manual-workspace-0.1.0.jar')
  const run = (exe, ...args) => execFileSync(exe, args, { cwd: info.outputDir, encoding: 'utf8', windowsHide: true })
  const url = 'jdbc:h2:file:' + info.outputPath('brief').replaceAll('\\', '/') + ';MODE=PostgreSQL;WRITE_DELAY=0'
  const h2 = run('jar', 'tf', jar).split(/\r?\n/).find(name => /^BOOT-INF\/lib\/h2-.*\.jar$/.test(name))
  run('jar', 'xf', jar, h2)
  return {
    sql(statement) {
      const result = run('java', '-cp', h2, 'org.h2.tools.Shell', '-url', url, '-user', '', '-password', '', '-sql', statement)
      expect(result).not.toContain('Error:')
      return result
    },
    start(overrides = {}) {
      return startApp(port, redisPort, { DELIVERY_JDBC_URL: url, DELIVERY_DB_USER: '', DELIVERY_DB_PASSWORD: '',
        WORKBENCH_ENABLED: 'true', BRIEF_NAMESRV: '', JAVA_TOOL_OPTIONS: '"-Duser.home=' + info.outputDir + '"',
        LOGGING_FILE_NAME: info.outputPath('app.log'), ...overrides })
    },
  }
}

async function register(api, data) {
  await expect.poll(async () => (await api.get('/projects.html').catch(() => null))?.status(),
    { timeout: 35000 }).toBe(200)
  const response = await api.post('/api/accounts', { data })
  expect(response.status()).toBe(200)
}

async function scope(api, window = 'today') {
  const result = await api.get(activity, { params: { window } })
  expect(result.status()).toBe(200)
  const { factsRevision, accessRevision } = await result.json()
  return { window, factsRevision, accessRevision }
}

test('只读概览不派发，离线并发申请只建一个作业，按本人查延迟状态', async ({ playwright }, info) => {
  test.setTimeout(90000)
  const db = database(info)
  const api = await playwright.request.newContext({ baseURL })
  const other = await playwright.request.newContext({ baseURL })
  const app = db.start()
  try {
    await register(api, login())
    const data = await scope(api)
    await scope(api, 'week')
    const refresh = () => api.post(root + '/refresh', { data })
    const results = await Promise.all(Array.from({ length: 5 }, refresh))
    for (const res of results) expect(res.status()).toBe(202)
    const jobs = await Promise.all(results.map(r => r.json()))
    expect(new Set(jobs.map(j => j.jobId)).size).toBe(1)
    const path = root + '/' + jobs[0].jobId
    const status = await api.get(path)
    expect(status.status()).toBe(200)
    expect(await status.json()).toMatchObject({ ...data, state: 'delayed', result: null })
    await register(other, login())
    expect((await other.get(path)).status()).toBe(404)
    expect((await api.get(activity)).status()).toBe(200)
  } finally {
    await stop(app)
    await api.dispose()
    await other.dispose()
  }
  expect(db.sql('select count(*) from brief_job')).toMatch(/\n1\r?\n/)
  expect(db.sql('select count(*) from brief_outbox where sent_at is null')).toMatch(/\n1\r?\n/)
})


test('作业和待发事件写入后，目标更新异常使本次申请整体回滚', async ({ playwright }, info) => {
  test.setTimeout(95000)
  const db = database(info)
  const api = await playwright.request.newContext({ baseURL })
  const boot = db.start()
  try {
    await register(api, login())
    await scope(api)
    await scope(api, 'week')
  } finally { await stop(boot) }
  expect(db.sql('select count(*) from brief_job')).toMatch(/\n0\r?\n/)
  db.sql('alter table brief_target add constraint fault_before_commit check (generation = 0)')
  const app = db.start()
  try {
    await register(api, login())
    const data = await scope(api)
    const response = await api.post(root + '/refresh', { data })
    expect(response.status()).toBeGreaterThanOrEqual(500)
    expect((await api.get(activity)).status()).toBe(200)
  } finally {
    await api.dispose()
    await stop(app)
  }
  for (const table of ['brief_target', 'brief_job', 'brief_outbox', 'brief_received']) {
    expect(db.sql('select count(*) from ' + table)).toMatch(/\n0\r?\n/)
  }
})


test('真实 RocketMQ 离线不执行，恢复补投，按组去重并复用本人有效解读', async ({ playwright }, info) => {
  test.skip(!process.env.BRIEF_ROCKETMQ_HOME, '需要隔离的 RocketMQ 5.5.0 发行包')
  test.setTimeout(150000)
  const db = database(info)
  const api = await playwright.request.newContext({ baseURL })
  const calls = []
  let release
  const paused = new Promise(resolve => { release = resolve })
  const provider = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    calls.push(JSON.parse(body))
    if (calls.length === 2) await paused
    res.end(JSON.stringify({ choices: [{ message: { content: '今日无未结职责，可查看近期动态。' } }], usage: { total_tokens: 33 } }))
  })
  provider.listen(0, '127.0.0.1')
  await once(provider, 'listening')
  const url = 'http://127.0.0.1:' + provider.address().port + '/brief'
  const secret = randomUUID()
  const settings = { BRIEF_NAMESRV: namesrv, BRIEF_TOPIC: 'BriefTest', BRIEF_GROUP: 'BriefTestConsumer',
    MANUAL_MODEL_URL: url, MANUAL_MODEL_GRANTS: url + '|test-model|personal|brief|1',
    MANUAL_MODEL_OPS_KEY: secret, MANUAL_MODEL_TIMEOUT: '5000' }
  const redis = startRedis(redisPort)
  const app = db.start(settings)
  let queue
  try {
    await register(api, login())
    const data = await scope(api)
    const refresh = () => api.post(root + '/refresh', { data })
    const response = await refresh()
    expect(response.status()).toBe(202)
    const { jobId } = await response.json()
    const status = async () => (await api.get(root + '/' + jobId)).json()
    await expect.poll(async () => (await status()).state, { timeout: 15000 }).toBe('delayed')
    expect(calls).toHaveLength(0)
    expect(await scope(api)).toEqual(data)
    queue = broker(info)
    await expect.poll(() => readFileSync(info.outputPath('broker.log'), 'utf8'), { timeout: 22000 }).toContain('RocketMQ ready')
    await expect.poll(async () => (await status()).state, { timeout: 50000 }).toBe('complete')
    expect(await status()).toMatchObject({ result: '今日无未结职责，可查看近期动态。', ...data })
    queue.stdin.write('D')
    await expect.poll(() => readFileSync(info.outputPath('broker.log'), 'utf8'), { timeout: 18000 }).toContain('Duplicate acknowledged')
    const envelope = JSON.parse(readFileSync(info.outputPath('envelope.json'), 'utf8'))
    expect(envelope).toEqual({ jobId, traceId: jobId, eventId: expect.stringMatching(/^[a-f0-9-]{36}$/),
      occurredAt: expect.any(Number), type: 'BriefRequested', contract: 1 })
    const hit = await refresh()
    expect(hit.status()).toBe(200)
    expect(await hit.json()).toMatchObject({ jobId, state: 'complete' })
    expect(calls).toHaveLength(1)
    expect(JSON.parse(calls[0].messages[1].content)).toEqual({ window: 'today', open: 0, changes: 0 })
    const diagnostics = await api.get('/api/diagnostics/turns/' + jobId, { headers: { 'X-Diagnostic-Key': secret } })
    expect((await diagnostics.json())[0]).toMatchObject({ scene: 'brief', calls: 1, tokens: 33, outcome: 'complete' })
    const owner = await playwright.request.newContext({ baseURL })
    try {
      await register(owner, login())
      const member = (await (await api.get('/api/account-session')).json()).account
      const project = await owner.post('/api/projects', { data: { name: '隔离项目' } })
      const path = '/api/projects/' + (await project.json()).id
      expect((await owner.post(path + '/members', { data: { account: member } })).status()).toBe(200)
      expect((await api.post(path + '/accept', { data: {} })).status()).toBe(200)
      const queued = await api.post(root + '/refresh', { data: await scope(api, 'week') })
      expect(queued.status()).toBe(202)
      const nextJob = (await queued.json()).jobId
      await expect.poll(() => calls.length, { timeout: 12000 }).toBe(2)
      expect((await owner.delete(path + '/members/' + member)).ok()).toBe(true)
      release()
      await expect.poll(async () => (await (await api.get('/api/diagnostics/turns/' + nextJob,
        { headers: { 'X-Diagnostic-Key': secret } })).json())[0]?.outcome).toBe('stale')
      expect(await (await api.get(root + '/' + nextJob)).json()).toMatchObject({ state: 'stale', result: null })
      expect((await owner.post(path + '/members', { data: { account: member } })).status()).toBe(200)
      expect((await api.post(path + '/accept', { data: {} })).status()).toBe(200)
      expect(await (await api.get(root + '/' + nextJob)).json()).toMatchObject({ state: 'stale', result: null })
    } finally { await owner.dispose() }
    expect(await status()).toMatchObject({ state: 'stale', result: null })
    expect((await refresh()).status()).toBe(409)
  } finally {
    await stop(app)
    release()
    if (queue) await stop(queue)
    await stop(redis)
    provider.closeAllConnections()
    provider.close()
    await api.dispose()
  }
  expect(db.sql("select count(*) from brief_outbox o join brief_job j on o.job_id=j.job_id where j.period='today' and o.sent_at is not null and o.attempts >= 2")).toMatch(/\n1\r?\n/)
  expect(db.sql("select count(*) from brief_received where consumer_group='BriefTestConsumer'")).toMatch(/\n2\r?\n/)
  expect(db.sql("select count(*) from brief_job where state='stale' and result_text is null")).toMatch(/\n1\r?\n/)
})
