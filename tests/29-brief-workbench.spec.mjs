import { createServer } from 'node:http'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { localQueue } from './brief-rocketmq.mjs'
import { startRedis } from './redis-server.mjs'

import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { startApp, stop } from './runtime-app.mjs'

const port = 20291, redisPort = 20292
const baseURL = 'http://127.0.0.1:' + port
const briefs = '/api/workbench/briefs'
const start = (info, overrides) => startApp(port, redisPort, {
  DELIVERY_JDBC_URL: 'jdbc:h2:mem:dynamic;MODE=PostgreSQL;DB_CLOSE_DELAY=-1',
  WORKBENCH_ENABLED: 'true', BRIEF_NAMESRV: '', LOGGING_FILE_NAME: info.outputPath('app.log'),
  JAVA_TOOL_OPTIONS: '"-Duser.home=' + info.outputDir + '"', ...overrides,
})

async function post(api, path, data) {
  const r = await api.post(path, { data })
  expect(r.ok(), await r.text()).toBeTruthy()
  return r.json()
}

async function register(api) {
  await expect.poll(async () => (await api.get('/projects.html').catch(() => null))?.status(),
    { timeout: 35000 }).toBe(200)
  const account = 'dynamic-' + randomUUID()
  await post(api, '/api/accounts', { account, password: 'synthetic-only' })
  return account
}

async function scope(api, project, window = 'today') {
  const r = await api.get('/api/workbench/activity', { params: { project, window } })
  expect(r.status()).toBe(200)
  const { factsRevision, accessRevision } = await r.json()
  return { project, window, factsRevision, accessRevision }
}

test('同一人两个项目与个人窗口互不覆盖，热点只建一代，撤权和重加均不能复用旧范围', async ({ playwright }, info) => {
  test.setTimeout(80000)
  const api = await playwright.request.newContext({ baseURL })
  const other = await playwright.request.newContext({ baseURL })
  const app = start(info)
  try {
    const member = await register(api)
    await register(other)
    const { id: a } = await post(api, '/api/projects', { name: '甲' })
    const { id: b } = await post(other, '/api/projects', { name: '乙' })
    const path = '/api/projects/' + b
    const join = async () => {
      await post(other, path + '/members', { account: member })
      await post(api, path + '/accept', {})
    }
    await join()
    const shared = await scope(api, b)
    const refresh = data => post(api, briefs + '/refresh', data)
    const jobs = await Promise.all(Array.from({ length: 6 }, () => refresh(shared)))
    expect(new Set(jobs.map(j => j.jobId)).size).toBe(1)
    const job = jobs[0]
    expect(job).toMatchObject({ ...shared, state: 'delayed', result: null })
    expect(job.accessRevision).toBeTruthy()
    const own = await refresh(await scope(api, a))
    const week = await refresh(await scope(api, b, 'week'))
    const me = await refresh(await scope(api))
    const another = await post(other, briefs + '/refresh', await scope(other, b))
    expect(new Set([own, week, me, job, another].map(j => j.jobId)).size).toBe(5)
    const status = briefs + '/' + job.jobId
    expect((await other.get(status)).status()).toBe(404)
    expect((await api.post(briefs + '/refresh', { data: { ...shared, project: a } })).status()).toBe(409)
    expect((await other.delete(path + '/members/' + member)).ok()).toBe(true)
    expect((await api.get(status)).status()).toBe(404)
    expect((await api.post(briefs + '/refresh', { data: shared })).status()).toBe(404)
    await join()
    expect(await (await api.get(status)).json()).toMatchObject({ state: 'stale', result: null })
    expect((await refresh(await scope(api, b))).jobId).not.toBe(job.jobId)
    expect((await refresh(await scope(api, a))).jobId).toBe(own.jobId)
  } finally {
    await stop(app)
    await api.dispose()
    await other.dispose()
  }
})

test('仅可见范围订阅，连续发布合并更新，周期检查不重复申请也不复活已取消的任务', async ({ playwright }, info) => {
  test.setTimeout(75000)
  const api = await playwright.request.newContext({ baseURL })
  const app = start(info, { BRIEF_CHECK_MS: '3000' })
  try {
    await register(api)
    const { id: project } = await post(api, '/api/projects', { name: '动态项目' })
    const old = await scope(api, project)
    const current = () => api.get(briefs + '/current', { params: { project, window: 'today' } })
    expect((await current()).status()).toBe(404)
    const visible = data => post(api, briefs + '/refresh', { ...data, visible: true })
    const first = await visible(old)
    const status = async () => (await (await current()).json())
    expect(await status()).toMatchObject({ jobId: first.jobId })
    await Promise.all(['第一份', '第二份'].map(name => post(api, '/api/projects/' + project + '/documents',
      { filename: name + '.md', text: '只用本地统计' })))
    const latest = await scope(api, project)
    expect((await api.post(briefs + '/refresh', { data: old })).status()).toBe(409)
    await expect.poll(status, { timeout: 2700 }).toMatchObject({ ...latest, state: 'delayed' })
    const next = await status()
    expect(next.jobId).not.toBe(first.jobId)
    expect(next.generation).toBe(2)
    await post(api, briefs + '/' + next.jobId + '/cancel', {})
    expect(await visible(latest)).toMatchObject({ state: 'cancelled' })
    // Membership changes have no document event. Personal refresh relies on the timer here.
    await visible(await scope(api))
    await post(api, '/api/projects', { name: '新增项目' })
    const me = await scope(api)
    // A stale generation is hidden while the scheduled replacement is pending.
    await expect.poll(async () => {
      const current = await api.get(briefs + '/current?window=today')
      if (current.status() === 204) return null
      expect(current.status()).toBe(200)
      return (await current.json()).accessRevision
    },
      { timeout: 9000 }).toBe(me.accessRevision)
    expect(await status()).toMatchObject({ jobId: next.jobId, state: 'cancelled' })
  } finally {
    await stop(app)
    await api.dispose()
  }
})

// Keep the dynamic brief regression in the full run, isolated from ticket 28's broker.
test('F18 先成为目标，迟到 F17 不可见，追问重新核实并仅外发同范围统计', async ({ playwright }, info) => {
  test.skip(!process.env.BRIEF_ROCKETMQ_HOME, '需要本地 RocketMQ')
  test.setTimeout(155000)
  const api = await playwright.request.newContext({ baseURL })
  const owner = await playwright.request.newContext({ baseURL })
  const calls = []
  let release
  const hold = new Promise(resolve => { release = resolve })
  const provider = createServer(async (req, res) => {
    let body = ''
    for await (const part of req) body += part
    const { messages } = JSON.parse(body)
    const index = calls.push(JSON.parse(messages[1].content))
    if (index === 1) await hold
    if (index === 5) { res.writeHead(503).end(); return }
    res.end(JSON.stringify({ choices: [{ message: { content: '范围统计 ' + index } }],
      usage: { total_tokens: 10 } }))
  })
  provider.listen(0, '127.0.0.1')
  await once(provider, 'listening')
  const url = 'http://127.0.0.1:' + provider.address().port + '/fixture'
  const redis = startRedis(redisPort)
  const { namesrv, broker } = localQueue(20293)
  const queue = broker(info)
  const app = start(info, {
    BRIEF_NAMESRV: namesrv, BRIEF_TOPIC: 'BriefTest', BRIEF_GROUP: 'BriefTestConsumer',
    MANUAL_MODEL_URL: url, MANUAL_MODEL_TIMEOUT: '15000', DELIVERY_MODEL_LIMIT: '30',
    MANUAL_MODEL_GRANTS: ['projects', 'personal'].map(s => url + '|test-model|' + s + '|brief|1').join(';'),
  })
  try {
    await expect.poll(() => readFileSync(info.outputPath('broker.log'), 'utf8'), { timeout: 20000 }).toContain('RocketMQ ready')
    const member = await register(api)
    await register(owner)
    const { id: project } = await post(owner, '/api/projects', { name: '未授权外发名称' })
    const path = '/api/projects/' + project
    await post(owner, path + '/members', { account: member })
    await post(api, path + '/accept', {})
    await post(api, '/api/projects', { name: '另一项目' })
    const refresh = data => post(api, briefs + '/refresh', data)
    const status = async job => (await api.get(briefs + '/' + job.jobId)).json()
    const done = (job, n) => expect.poll(() => status(job), { timeout: 30000 })
      .toMatchObject({ result: '范围统计 ' + n, analyzedAt: expect.any(String), state: 'complete' })
    const old = await scope(api, project)
    const f17 = await refresh(old)
    await expect.poll(() => calls.length, { timeout: 40000 }).toBe(1)
    await post(api, '/api/projects/' + project + '/documents', { filename: '标题.md', text: '禁止外发原文' })
    const scope18 = await scope(api, project)
    expect((await api.post(briefs + '/refresh', { data: { ...old, topic: 'changes' } })).status()).toBe(409)
    const f18 = await refresh(scope18)
    release()
    await done(f18, 2)
    expect(await status(f17)).toMatchObject({ result: null, state: 'stale' })
    const follow = await refresh({ ...scope18, topic: 'changes' })
    expect(follow.jobId).not.toBe(f18.jobId)
    await done(follow, 3)
    expect(calls[2]).toEqual({ window: 'today', open: 0, changes: 1, sharedVersions: 1, dutyChanges: 0 })
    expect(await refresh(scope18)).toMatchObject({ jobId: f18.jobId, result: '范围统计 2' })
    const me = await refresh({ ...await scope(api), topic: 'changes' })
    await done(me, 4)
    expect(calls[3]).toEqual({ window: 'today', open: 0, changes: 0, sharedVersions: 0, dutyChanges: 0 })
    const usage = await (await api.get('/api/workbench/usage?group=project')).json()
    expect(usage.groups).toEqual(expect.arrayContaining([expect.objectContaining({ key: project, totals: expect.objectContaining({ calls: 3 }) })]))
    await post(api, '/api/projects/' + project + '/documents', { filename: '新资料.md', text: '变更' })
    expect(await status(follow)).toMatchObject({ result: null, state: 'stale' })
    expect(await status(f18)).toMatchObject({ result: null, state: 'stale' })
    expect(calls).toHaveLength(4)
    const changed = await scope(api, project)
    const failed = await refresh({ ...changed, visible: true })
    await expect.poll(() => status(failed), { timeout: 16000 }).toMatchObject({ state: 'uncertain', result: null })
    expect(await refresh({ ...changed, visible: true })).toMatchObject({ jobId: failed.jobId, state: 'uncertain' })
    const restore = topic => api.get(briefs + '/current', { params: { project, window: 'today', topic } })
    expect(await (await restore('summary')).json()).toMatchObject({ jobId: failed.jobId, billingUncertain: true })
    expect((await restore('changes')).status()).toBe(204)
    expect(await (await api.get(briefs + '/current?window=today&topic=changes')).json())
      .toMatchObject({ jobId: me.jobId, billingUncertain: false, previousBillingUncertain: false })
    expect(await scope(api, project)).toEqual(changed)
    expect(calls).toHaveLength(5)

    const report = async group => {
      const result = await api.get('/api/workbench/usage?group=' + group)
      expect(result.status()).toBe(200)
      return result.json()
    }
    // A cached hit and an uncertain job must use the same permission as a completed job.
    await expect.poll(async () => (await report('task')).totals).toMatchObject({ calls: 5, cacheHits: 1, unconfirmed: 0 })
    const before = await report('task')
    const restricted = [f17, f18, follow, failed].map(job => job.jobId)
    expect(before.groups.map(g => g.key)).toEqual(expect.arrayContaining([...restricted, me.jobId]))
    expect((await owner.delete(path + '/members/' + member)).ok()).toBe(true)
    expect((await api.get(briefs + '/' + f18.jobId)).status()).toBe(404)
    expect((await restore('summary')).status()).toBe(404)
    for (const group of ['project', 'task', 'conversation']) {
      const result = await report(group)
      expect(result.totals).toEqual(before.totals)
      for (const id of [...restricted, project, '未授权外发名称']) expect(JSON.stringify(result)).not.toContain(id)
      if (group === 'task') expect(result.groups.map(g => g.key)).toContain(me.jobId)
    }
  } finally {
    release()
    await owner.dispose()
    await stop(app)
    await stop(queue)
    await stop(redis)
    provider.closeAllConnections()
    provider.close()
    await api.dispose()
  }
})

test('真实页面首次可见后申请个人与项目解读，切窗后追问不携带旧范围，队列离线仍看事实', async ({ browser }, info) => {
  test.setTimeout(65000)
  const page = await browser.newPage({ baseURL })
  const api = page.request
  const app = start(info)
  const refreshes = []
  page.on('request', req => {
    if (req.url().endsWith(briefs + '/refresh')) refreshes.push(req.postDataJSON())
  })
  try {
    await register(api)
    const { id: project } = await post(api, '/api/projects', { name: '当前项目' })
    await page.goto('/workbench/')
    await expect(page.getByText(/解读延迟/)).toBeVisible({ timeout: 9000 })
    expect(refreshes).toHaveLength(1)
    expect(refreshes[0]).toMatchObject({ visible: true, window: 'today' })
    expect(refreshes[0].project).toBeUndefined()
    await page.goto('/workbench/p/' + project)
    await expect(page.getByText(/解读延迟/)).toBeVisible()
    expect(refreshes.at(-1)).toMatchObject({ visible: true, window: 'today', project })
    await page.getByRole('button', { name: '近七天', exact: true }).click()
    await expect.poll(() => refreshes.at(-1).window).toBe('week')
    await page.getByRole('button', { name: /追问 AI/ }).click()
    await expect.poll(() => refreshes.at(-1)).toMatchObject({ topic: 'changes', project, window: 'week', visible: false })
    await page.getByRole('button', { name: /近期资料/ }).click()
    await expect(page.getByRole('heading', { name: '近期资料 · 近七天' })).toBeVisible()
  } finally {
    await page.close()
    await stop(app)
  }
})

if (process.env.BRIEF_DYNAMIC_OLD_JAR) test('旧版库升级保留个人作业和原发件，策略变动时旧结果失效，再启动仍可读取新范围', async ({ playwright }, info) => {
  test.setTimeout(125000)
  const api = await playwright.request.newContext({ baseURL })
  const user = { account: 'old-' + randomUUID(), password: 'synthetic-only' }
  const database = { DELIVERY_JDBC_URL: 'jdbc:h2:file:' + info.outputPath('upgrade').replaceAll('\\', '/') + ';MODE=PostgreSQL;WRITE_DELAY=0' }
  let app = start(info, { ...database, MANUAL_TEST_JAR: process.env.BRIEF_DYNAMIC_OLD_JAR })
  async function login(path) {
    await expect.poll(async () => (await api.get('/projects.html').catch(() => null))?.status(),
      { timeout: 35000 }).toBe(200)
    await post(api, path, user)
  }
  const restart = async () => {
    await stop(app)
    app = start(info, database)
    await login('/api/account-session')
  }
  try {
    await login('/api/accounts')
    const old = await post(api, briefs + '/refresh', await scope(api))
    await restart()
    expect(await (await api.get(briefs + '/' + old.jobId)).json())
      .toMatchObject({ state: 'stale', result: null, generation: 1, topic: 'summary', project: null })
    const fresh = await post(api, briefs + '/refresh', await scope(api))
    expect(fresh).toMatchObject({ state: 'delayed', generation: 2 })
    await restart()
    expect(await (await api.get(briefs + '/' + fresh.jobId)).json()).toMatchObject({ state: 'delayed', generation: 2 })
  } finally {
    await stop(app)
    await api.dispose()
  }
})
