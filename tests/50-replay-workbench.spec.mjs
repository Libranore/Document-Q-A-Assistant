import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { localQueue } from './brief-rocketmq.mjs'
import { startApp, stop } from './runtime-app.mjs'

const events = '/api/diagnostics/events'
const inbox = '/api/workbench/notifications'
async function json(response) {
  expect(response.status(), await response.text()).toBe(200)
  return response.json()
}
const post = (api, url, data = {}) => api.post(url, { data }).then(json)
const get = (api, url) => api.get(url).then(json)
async function fixture(playwright, info, run) {
  test.setTimeout(120000)
  const { namesrv, broker } = localQueue(24575)
  const api = await playwright.request.newContext({ baseURL: 'http://127.0.0.1:24566' })
  const key = randomUUID(), write = randomUUID()
  const headers = { 'X-Diagnostic-Key': key }
  const app = startApp(24566, 18174, {
    MANUAL_MODEL_OPS_KEY: key, WORKBENCH_REPLAY_KEY: write,
    BRIEF_NAMESRV: namesrv, BRIEF_TOPIC: 'BriefTest', BRIEF_GROUP: 'BriefTestConsumer',
    DELIVERY_SYNC_PERIOD_MS: '600000', LOGGING_FILE_NAME: info.outputPath('app.log'),
    JAVA_TOOL_OPTIONS: '"-Duser.home=' + info.outputDir + '" -XX:ActiveProcessorCount=2 -XX:TieredStopAtLevel=1',
  })
  const show = (params = {}) => api.get(events, { headers, params }).then(json)
  const replay = (event, authorized = true) => api.post(events + '/replay', {
    headers: authorized ? { ...headers, 'X-Replay-Key': write } : headers,
    data: { eventId: event.eventId, traceId: event.traceId },
  })
  try {
    await expect.poll(async () => (await api.get('/projects.html').catch(() => null))?.status(),
      { timeout: 30000 }).toBe(200)
    const account = 'events-' + randomUUID()
    await post(api, '/api/accounts', { account, password: 'test-only' })
    const { id } = await post(api, '/api/projects', { name: '仅内部可见的项目' })
    await run({ api, account, id, root: '/api/projects/' + id, show, replay, broker })
  } finally {
    await stop(app)
    await api.dispose()
  }
}

test('只读诊断不能回放，受控回放原通知后队列补投仍保持一次且不重置已读', async ({ playwright }, info) => {
  test.skip(!process.env.BRIEF_ROCKETMQ_HOME, '需要本地 RocketMQ')
  await fixture(playwright, info, async ({ api, account, id, root, show, replay, broker }) => {
    expect((await api.get(events)).status()).toBe(403)
    await post(api, '/api/workbench/follows', { project: id, kind: 'project', id, following: true })
    const publish = () => post(api, root + '/documents', { filename: '内部预案.md', text: '仅供授权人员核对' })
    await publish()
    expect((await get(api, inbox)).unread).toBe(0)
    const before = await show({ type: 'WorkbenchNotice' })
    expect(before.pending).toBe(1)
    expect(before.oldestPendingMs).toBeGreaterThanOrEqual(0)
    const [notice] = before.items
    const byTrace = { traceId: notice.traceId }
    expect((await show(byTrace)).items).toHaveLength(1)
    expect((await replay(notice, false)).status()).toBe(403)
    const wrong = randomUUID()
    expect((await replay({ ...notice, traceId: wrong })).status()).toBe(409)
    expect((await show({ traceId: wrong })).audit).toEqual([])
    expect((await show(byTrace)).audit).toMatchObject([{ traceId: notice.traceId, outcome: 'rejected' }])
    await expect.poll(async () => (await replay(notice)).status()).toBe(200)
    const first = await get(api, inbox)
    expect(first.items[0].ids).toEqual([notice.eventId])
    await post(api, inbox + '/read', { ids: [notice.eventId] })
    expect(await replay(notice).then(json)).toMatchObject({ outcome: 'duplicate' })
    const after = await show(byTrace)
    expect(after.items[0]).toMatchObject({ phase: 'delivered', duplicateCount: 1 })
    expect(after.items[0].visibleDelayMs).toBeGreaterThanOrEqual(0)
    expect(after.audit.map(a => a.outcome)).toEqual(expect.arrayContaining(['duplicate', 'replayed', 'rejected']))
    expect(JSON.stringify(after)).not.toMatch(/内部预案|仅供授权|仅内部可见|password|token/i)
    expect(JSON.stringify(after)).not.toContain(account)
    await publish()
    const queue = broker(info)
    try {
      const log = () => readFileSync(info.outputPath('broker.log'), 'utf8')
      await expect.poll(log, { timeout: 30000 }).toContain('RocketMQ ready')
      await expect.poll(async () => (await get(api, inbox)).unread, { timeout: 40000 }).toBe(1)
      queue.stdin.write('D')
      await expect.poll(log, { timeout: 20000 }).toContain('Duplicate acknowledged')
      await expect.poll(async () => (await show({ type: 'WorkbenchNotice' })).items.some(
        row => row.eventId !== notice.eventId && row.duplicateCount > 0)).toBe(true)
      expect((await get(api, inbox)).items.map(i => i.read).sort()).toEqual([false, true])
    } finally { await stop(queue) }
  })
})

test('按职责周期核对待办和提醒，重复回放幂等，解除授权后拒绝原请求', async ({ playwright }, info) => {
  await fixture(playwright, info, async ({ api, root, show, replay }) => {
    await post(api, '/api/gitlab/token', { token: 'pat-4301' })
    await post(api, root + '/repositories', { repositoryIds: [21] })
    await post(api, root + '/sync')
    const [event] = (await show({ type: 'GitLabDutyChanged' })).items
    const [notice] = (await show({ type: 'WorkbenchNotice' })).items
    const todos = '/api/workbench/todos'
    expect((await get(api, todos)).count).toBe(0)
    const results = await Promise.all([replay(event).then(json), replay(event).then(json)])
    expect(results.map(r => r.outcome).sort()).toEqual(['duplicate', 'replayed'])
    expect(await replay(notice).then(json)).toMatchObject({ outcome: 'replayed' })
    expect((await get(api, todos)).count).toBe(1)
    expect((await get(api, inbox)).unread).toBe(1)
    expect((await api.delete('/api/gitlab')).ok()).toBe(true)
    expect((await replay(event)).status()).toBe(409)
    expect((await replay(notice)).status()).toBe(409)
    expect((await get(api, todos)).count).toBe(0)
    expect((await get(api, inbox)).unread).toBe(0)
  })
})

test('按作业查积压，拒绝已取消简报和换版手册，原批次只激活一次', async ({ playwright }, info) => {
  await fixture(playwright, info, async ({ api, show, replay }) => {
    const briefs = '/api/workbench/briefs'
    const { factsRevision, accessRevision } = await get(api, '/api/workbench/activity?window=today')
    const brief = await api.post(briefs + '/refresh', { data: { factsRevision, accessRevision, window: 'today' } })
    expect(brief.status()).toBe(202)
    const { jobId } = await brief.json()
    const [pending] = (await show({ jobId })).items
    expect(pending).toMatchObject({ type: 'BriefRequested', phase: 'pending', jobId })
    await post(api, briefs + '/' + jobId + '/cancel')
    expect((await replay(pending)).status()).toBe(409)
    expect((await show({ jobId })).items[0].phase).toBe('cancelled')
    const again = await api.post(briefs + '/refresh', { data: { factsRevision, accessRevision, window: 'today' } })
    expect(again.status()).toBe(202)
    const next = (await again.json()).jobId
    const [fresh] = (await show({ jobId: next })).items
    expect(await replay(fresh).then(json)).toMatchObject({ outcome: 'replayed' })
    expect(await replay(fresh).then(json)).toMatchObject({ outcome: 'duplicate' })
    expect((await show({ traceId: fresh.traceId })).items[0].phase).not.toBe('pending')
    const upload = async (id = '') => {
      const res = await api.post('/api/manuals' + (id ? '/' + id + '/versions' : ''), {
        multipart: { file: { name: '核对.md', mimeType: 'text/markdown', buffer: Buffer.from('值班安排' + id) } },
      })
      const manual = (await res.json()).id
      await expect.poll(async () => (await get(api, '/api/manuals/' + manual)).versions[0].status).toBe('READY')
      return manual
    }
    const batch = async manual => {
      const res = await api.post('/api/workbench/jobs/documents', { data: [{ manual, version: 1 }] })
      expect(res.ok()).toBe(true)
      const receipt = await res.json()
      return (await show(receipt)).items[0]
    }
    const canceled = await batch(await upload())
    const [queued] = await get(api, '/api/workbench/jobs/documents')
    expect((await api.post('/api/workbench/jobs/' + canceled.jobId + '/cancel', { data: { version: queued.version } })).ok()).toBe(true)
    expect((await replay(canceled)).status()).toBe(409)
    expect((await show({ jobId: canceled.jobId })).items[0].phase).toBe('cancelled')
    const first = await batch(await upload())
    expect(await replay(first).then(json)).toMatchObject({ outcome: 'replayed' })
    await expect.poll(async () => (await show({ jobId: first.jobId })).items[0].phase).toBe('done')
    expect(await replay(first).then(json)).toMatchObject({ outcome: 'duplicate' })
    const manual = await upload()
    const obsolete = await batch(manual)
    await upload(manual)
    expect((await replay(obsolete)).status()).toBe(409)
    expect((await show({ eventId: obsolete.eventId })).items[0].phase).toBe('pending')
  })
})


test('旧报告和已取消任务的积压通知不可补发，不产生新的职责或阅读记录', async ({ playwright }, info) => {
  await fixture(playwright, info, async ({ api, root, show, replay }) => {
    const repo = 'delivery/replay-' + randomUUID().replaceAll('-', '')
    await post(api, root + '/repository', { repository: repo })
    await post(api, root + '/connection', { token: 'full-' + repo })
    const stage = stage => api.post('http://127.0.0.1:18173/delivery-stage', { params: { repo, stage } })
    await stage('failed')
    const task = await post(api, root + '/tasks', { issue: 17, mr: 8, environment: 'production' })
    const url = root + '/tasks/' + task.id
    const list = () => show({ type: 'WorkbenchNotice' })
    const [old] = (await list()).items
    await stage('conflict')
    expect(await get(api, url)).toMatchObject({ read: false, completed: false })
    const latest = (await list()).items.find(i => i.eventId !== old.eventId)
    expect(latest).toBeTruthy()
    expect((await replay(old)).status()).toBe(409)
    await post(api, url + '/cancel', { reason: '已取消发布' })
    expect((await replay(latest)).status()).toBe(409)
    expect((await get(api, inbox)).unread).toBe(0)
    expect((await get(api, '/api/workbench/todos')).items.filter(t => !t.closed)).toEqual([])
    expect((await list()).audit.filter(r => r.outcome === 'rejected')).toHaveLength(2)
  })
})

test('送达、消费积压、发送耗尽与消费死信分开统计，重启后可查补投审计', async ({ playwright }, info) => {
  test.setTimeout(110000)
  const api = await playwright.request.newContext({ baseURL: 'http://127.0.0.1:24566' })
  const url = 'jdbc:h2:file:' + info.outputPath('events').replaceAll('\\', '/') + ';MODE=PostgreSQL;WRITE_DELAY=0'
  const key = randomUUID(), write = randomUUID()
  const headers = { 'X-Diagnostic-Key': key, 'X-Replay-Key': write }
  const boot = () => startApp(24566, 18174, {
    DELIVERY_JDBC_URL: url, DELIVERY_DB_USER: '', DELIVERY_DB_PASSWORD: '',
    MANUAL_MODEL_OPS_KEY: key, WORKBENCH_REPLAY_KEY: write, BRIEF_NAMESRV: '127.0.0.1:24575',
    JAVA_TOOL_OPTIONS: '"-Duser.home=' + info.outputDir + '" -XX:ActiveProcessorCount=2 -XX:TieredStopAtLevel=1',
  })
  const ready = () => expect.poll(async () => (await api.get('/projects.html').catch(() => null))?.status(),
    { timeout: 30000 }).toBe(200)
  const show = () => api.get(events, { headers, params: { type: 'WorkbenchNotice' } }).then(json)
  const user = { account: 'events-' + randomUUID(), password: 'synthetic-only' }
  let app = boot()
  try {
    await ready()
    await post(api, '/api/accounts', user)
    const { id } = await post(api, '/api/projects', { name: '演练' })
    await post(api, '/api/workbench/follows', { project: id, kind: 'project', id, following: true })
    for (let i = 0; i < 3; i++)
      await post(api, '/api/projects/' + id + '/documents', { filename: i + '.md', text: '断点样本' })
    const [failed, sent, poison] = (await show()).items
    await stop(app)
    // Recreate transport cut points in an offline copy of this test's database.
    const run = (exe, ...args) => execFileSync(exe, args, { cwd: info.outputDir, encoding: 'utf8', windowsHide: true })
    const jar = resolve(process.env.MANUAL_TEST_JAR || 'target/manual-workspace-0.1.0.jar')
    const h2 = run('jar', 'tf', jar).split(/\r?\n/).find(s => /^BOOT-INF\/lib\/h2-.*\.jar$/.test(s))
    run('jar', 'xf', jar, h2)
    const sql = stmt => run('java', '-cp', h2, 'org.h2.tools.Shell', '-url', url, '-user', '', '-password', '', '-sql', stmt)
    expect(sql(`
      update workbench_notice set retry_at=4000000000000,lease_until=0;
      update workbench_notice set attempts=8 where event_id='${failed.eventId}';
      update workbench_notice set sent_at=occurred_at,attempts=1 where event_id in ('${sent.eventId}','${poison.eventId}');
      insert into event_delivery_stats(event_id,failures,exhausted) values('${poison.eventId}',6,true);
    `)).not.toContain('Error:')
    app = boot()
    await ready()
    await post(api, '/api/account-session', user)
    const report = await show()
    expect(report).toMatchObject({ pending: 0, awaitingConsumer: 1, sendExhausted: 1, deadLetters: 1 })
    expect(report.items.find(r => r.eventId === poison.eventId)).toMatchObject({ deadLetter: true, consumptionFailures: 6 })
    for (const { eventId, traceId } of [poison, failed])
      expect(await api.post(events + '/replay', { headers, data: { eventId, traceId } }).then(json)).toMatchObject({ outcome: 'replayed' })
    expect((await get(api, inbox)).unread).toBe(2)
    await stop(app)
    expect(sql("select count(*) from event_replay_audit where outcome='replayed'")).toMatch(/\n2\r?\n/)
    expect(sql('select count(*) from notice_received')).toMatch(/\n2\r?\n/)
    app = boot()
    await ready()
    await post(api, '/api/account-session', user)
    expect(await show()).toMatchObject({ sendExhausted: 0, deadLetters: 0, awaitingConsumer: 1 })
    expect((await get(api, inbox)).unread).toBe(2)
  } finally {
    await stop(app)
    await api.dispose()
  }
})
