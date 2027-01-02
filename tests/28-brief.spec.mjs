import { test, expect } from '@playwright/test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { readFileSync, writeFileSync } from 'node:fs'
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
    const current = root + '/current?window=today'
    expect((await api.get(current)).status()).toBe(204)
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
    expect((await other.get(current)).status()).toBe(204)
    expect((await api.get(root + '/current?window=week')).status()).toBe(204)
    expect(await (await api.get(current)).json()).toEqual(await status.json())
    expect((await api.post('/api/projects', { data: { name: '范围已变化' } })).status()).toBe(200)
    expect((await api.get(current)).status()).toBe(204)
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
  let firstDispatch
  let release
  const paused = new Promise(resolve => { release = resolve })
  const provider = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    if (!calls.length) firstDispatch = performance.now()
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
    const requested = performance.now()
    const response = await refresh()
    const accepted = performance.now()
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
    const hitStart = performance.now()
    const hit = await refresh()
    const cachedMs = [performance.now() - hitStart]
    expect(hit.status()).toBe(200)
    expect(await hit.json()).toMatchObject({ jobId, state: 'complete' })
    expect(calls).toHaveLength(1)
    expect(JSON.parse(calls[0].messages[1].content)).toEqual({ window: 'today', open: 0, changes: 0 })
    const diagnostics = await api.get('/api/diagnostics/turns/' + jobId, { headers: { 'X-Diagnostic-Key': secret } })
    expect((await diagnostics.json())[0]).toMatchObject({ scene: 'brief', calls: 1, tokens: 33, outcome: 'complete' })
    const usage = await (await api.get('/api/workbench/usage?group=task')).json()
    expect(usage.groups).toMatchObject([{ key: jobId, totals: {
      calls: 1, cacheHits: 1, retries: 0, tokens: 33, costMicros: 33,
    } }])
    // Keep the original one-hit accounting assertion above. Time four more
    // authorized reuses without allowing a second model invocation.
    for (let i = 0; i < 4; i++) {
      const start = performance.now()
      const cached = await refresh()
      cachedMs.push(performance.now() - start)
      expect(cached.status()).toBe(200)
      expect(await cached.json()).toMatchObject({ jobId, state: 'complete' })
    }
    expect(calls).toHaveLength(1)
    expect(firstDispatch).toBeGreaterThan(accepted)
    writeFileSync(info.outputPath('brief-timings.json'), JSON.stringify({
      acceptedMs: accepted - requested, offlineQueueToProviderMs: firstDispatch - accepted, cachedMs,
    }))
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

test('恢复边界：仅本人可取消，已取消的消息不能再次执行', async ({ playwright }, info) => {
  test.setTimeout(65000)
  const db = database(info)
  const api = await playwright.request.newContext({ baseURL })
  const other = await playwright.request.newContext({ baseURL })
  const user = login()
  let app = db.start()
  try {
    await register(api, user)
    await register(other, login())
    const data = await scope(api)
    const refresh = async () => (await api.post(root + '/refresh', { data })).json()
    const { jobId } = await refresh()
    const path = root + '/' + jobId
    expect((await other.post(path + '/cancel')).status()).toBe(404)
    expect((await api.post(path + '/cancel')).status()).toBe(200)
    expect(await (await api.get(path)).json()).toMatchObject({ state: 'cancelled', result: null })
    const replacement = await refresh()
    expect(replacement.jobId).not.toBe(jobId)
    const current = root + '/current?window=today'
    expect((await (await api.get(current)).json()).jobId).toBe(replacement.jobId)
    await stop(app)
    db.sql("update brief_job set state='complete',result_text='旧解读',analyzed_at=1,expires_at=2 where not cancelled")
    app = db.start()
    await expect.poll(async () => (await api.get('/projects.html').catch(() => null))?.status(),
      { timeout: 35000 }).toBe(200)
    expect((await api.post('/api/account-session', { data: user })).status()).toBe(200)
    expect((await api.get(current)).status()).toBe(204)
  } finally {
    await stop(app)
    await api.dispose()
    await other.dispose()
  }
})

test('隔离队列恢复：已确认后崩溃，超期领取可恢复，已外发不明不能重复计费', async ({ playwright }, info) => {
  test.skip(!process.env.BRIEF_ROCKETMQ_HOME, '需要本地 RocketMQ')
  test.setTimeout(180000)
  const db = database(info)
  const api = await playwright.request.newContext({ baseURL })
  const redis = startRedis(redisPort)
  const user = login()
  const windows = []
  const provider = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    windows.push(JSON.parse(JSON.parse(body).messages[1].content).window)
    res.end(JSON.stringify({ choices: [{ message: { content: '已恢复' } }], usage: { total_tokens: 9 } }))
  })
  provider.listen(0, '127.0.0.1')
  await once(provider, 'listening')
  const url = 'http://127.0.0.1:' + provider.address().port + '/brief'
  const settings = { MANUAL_MODEL_URL: url, MANUAL_MODEL_GRANTS: url + '|test-model|personal|brief|1',
    BRIEF_GROUP: 'BriefTestConsumer', BRIEF_TOPIC: 'BriefTest', MANUAL_MODEL_TIMEOUT: '5000' }
  let app = db.start(settings), queue
  try {
    await register(api, user)
    const refresh = async window => (await api.post(root + '/refresh', { data: await scope(api, window) })).json()
    const safe = await refresh('today')
    const unknown = await refresh('week')
    const status = async job => (await api.get(root + '/' + job.jobId)).json()
    await stop(app)
    expect(windows).toEqual([])
    // Restore two durable cut points after activation commit. Only one call crossed the external boundary.
    db.sql(`insert into brief_received select 'BriefTestConsumer',event_id,1 from brief_outbox;
      update brief_outbox set sent_at=1;
      update brief_job set state=case when period='today' then 'claimed' else 'running' end,
        lease_until=1,attempts=1,execution_id='expired'`)
    queue = broker(info)
    await expect.poll(() => readFileSync(info.outputPath('broker.log'), 'utf8'), { timeout: 22000 }).toContain('RocketMQ ready')
    app = db.start({ ...settings, BRIEF_NAMESRV: namesrv })
    await expect.poll(async () => (await api.get('/projects.html').catch(() => null))?.status(), { timeout: 35000 }).toBe(200)
    expect((await api.post('/api/account-session', { data: user })).status()).toBe(200)
    await expect.poll(async () => (await status(unknown)).state, { timeout: 10000 }).toBe('uncertain')
    await expect.poll(async () => (await status(safe)).state, { timeout: 14000 }).toBe('complete')
    expect((await status(safe)).result).toBe('已恢复')
    const usage = await (await api.get('/api/workbench/usage?group=task')).json()
    expect(usage.totals).toMatchObject({ calls: 1, unconfirmed: 1, possiblyBilled: 1, retries: 0, tokens: 9 })
    expect(usage.groups.find(g => g.key === unknown.jobId).totals)
      .toMatchObject({ calls: 0, unconfirmed: 1, costMicros: null, tokens: null })
    expect(windows).toEqual(['today'])
  } finally {
    await stop(app)
    if (queue) await stop(queue)
    await stop(redis)
    provider.closeAllConnections()
    provider.close()
    await api.dispose()
  }
})

test('容量与补投：发送未标记与消费未确认重投仅执行一次，用户限额和 Redis 故障均持久等待', async ({ playwright }, info) => {
  test.skip(!process.env.BRIEF_ROCKETMQ_HOME, '需要隔离的 RocketMQ')
  test.setTimeout(200000)
  const db = database(info)
  const redis = startRedis(redisPort)
  const api = await playwright.request.newContext({ baseURL })
  const second = await playwright.request.newContext({ baseURL })
  const user = login()
  let calls = 0
  const provider = createServer(async (req, res) => {
    for await (const chunk of req) void chunk
    calls++
    res.end(JSON.stringify({ choices: [{ message: { content: '核验完成' } }], usage: { total_tokens: 10 } }))
  })
  provider.listen(0, '127.0.0.1')
  await once(provider, 'listening')
  const url = 'http://127.0.0.1:' + provider.address().port + '/brief'
  const settings = { MANUAL_MODEL_URL: url, MANUAL_MODEL_GRANTS: url + '|test-model|personal|brief|1',
    BRIEF_GROUP: 'BriefTestConsumer', BRIEF_TOPIC: 'BriefTest', MANUAL_MODEL_TIMEOUT: '5000',
    DELIVERY_MODEL_USER_LIMIT: '1', DELIVERY_MODEL_WINDOW_MS: '160000', DELIVERY_MODEL_LIMIT: '8' }
  let app = db.start(settings), queue
  try {
    await register(api, user)
    await stop(app)
    db.sql('alter table brief_outbox add constraint lost_marker check (sent_at is null)')
    queue = broker(info)
    const ready = () => readFileSync(info.outputPath('broker.log'), 'utf8')
    await expect.poll(ready, { timeout: 22000 }).toContain('RocketMQ ready')
    const restart = async () => {
      app = db.start({ ...settings, BRIEF_NAMESRV: namesrv })
      await expect.poll(async () => (await api.get('/projects.html').catch(() => null))?.status(), { timeout: 35000 }).toBe(200)
      expect((await api.post('/api/account-session', { data: user })).status()).toBe(200)
    }
    await restart()
    const refresh = async (client, window) => {
      const response = await client.post(root + '/refresh', { data: await scope(client, window) })
      expect(response.status()).toBe(202)
      const { jobId } = await response.json()
      return async () => (await (await client.get(root + '/' + jobId)).json()).state
    }
    const first = await refresh(api, 'today')
    await expect.poll(first, { timeout: 38000 }).toBe('complete')
    await stop(app)
    expect(db.sql('select count(*) from brief_outbox where sent_at is null')).toMatch(/\n1\r?\n/)
    db.sql('alter table brief_outbox drop constraint lost_marker')
    await restart()
    queue.stdin.write('D')
    await expect.poll(ready, { timeout: 35000 }).toContain('Duplicate acknowledged')
    expect(await first()).toBe('complete')
    const next = await refresh(api, 'week')
    await expect.poll(next, { timeout: 18000 }).toBe('waiting')
    expect(calls).toBe(1)
    await register(second, login())
    await expect.poll(await refresh(second, 'today'), { timeout: 15000 }).toBe('complete')
    await stop(redis)
    await expect.poll(await refresh(second, 'week'), { timeout: 15000 }).toBe('waiting')
    expect(calls).toBe(2)
  } finally {
    await stop(app)
    if (queue) await stop(queue)
    await stop(redis)
    provider.closeAllConnections()
    provider.close()
    await api.dispose()
    await second.dispose()
  }
  expect(db.sql('select count(*) from brief_received')).toMatch(/\n4\r?\n/)
  expect(db.sql('select count(*) from brief_outbox where sent_at is null')).toMatch(/\n0\r?\n/)
})

test('到达投递上限的旧租约进入死信，可按作业与事件定位，重试采用新代次', async ({ playwright }, info) => {
  test.setTimeout(75000)
  const db = database(info)
  const api = await playwright.request.newContext({ baseURL })
  const user = login()
  let app = db.start()
  try {
    await register(api, user)
    const data = await scope(api)
    const refresh = async () => (await api.post(root + '/refresh', { data })).json()
    const { jobId } = await refresh()
    await stop(app)
    db.sql("update brief_outbox set attempts=8,lease_id='stopped',lease_until=1")
    app = db.start({ BRIEF_NAMESRV: namesrv })
    await expect.poll(async () => (await api.get('/projects.html').catch(() => null))?.status(), { timeout: 30000 }).toBe(200)
    expect((await api.post('/api/account-session', { data: user })).status()).toBe(200)
    const status = async () => (await api.get(root + '/' + jobId)).json()
    await expect.poll(async () => (await status()).state, { timeout: 8000 }).toBe('dead')
    expect((await refresh()).jobId).not.toBe(jobId)
    expect((await status()).state).toBe('stale')
  } finally {
    await stop(app)
    await api.dispose()
  }
  expect(db.sql("select count(*) from brief_outbox where attempts=8 and event_id is not null and job_id=trace_id")).toMatch(/\n1\r?\n/)
})

test('容量隔离：项目预算、供应方、全局和后台并发上限保留交互名额', async ({}, info) => {
  const { delimiter } = await import('node:path')
  info.outputPath('Capacity.java')
  const dir = info.outputDir
  const run = (cmd, args) => execFileSync(cmd, args, { cwd: dir, encoding: 'utf8', windowsHide: true })
  const jar = resolve(process.env.MANUAL_TEST_JAR || 'target/manual-workspace-0.1.0.jar')
  const redis = startRedis(18535)
  try {
    run('jar', ['xf', jar, 'BOOT-INF/classes', 'BOOT-INF/lib'])
    const cp = ['.', 'BOOT-INF/classes', 'BOOT-INF/lib/*'].join(delimiter)
    writeFileSync(info.outputPath('Capacity.java'), `
package local.workspace;
import java.util.*;
import com.fasterxml.jackson.databind.ObjectMapper;
public class Capacity {
    static final String endpoint="http://127.0.0.1:18082/fixture";
    static ModelPolicy policy(String provider,int cap,int calls,int budget) {
        return new ModelPolicy(new ObjectMapper(),endpoint,"test","key-"+provider,
            endpoint+"|test|personal|brief,document,question|1","redis://127.0.0.1:18535",
            calls,60000,10000,100,2000,cap,100,budget,1,1,100000);
    }
    static ModelPolicy.Lease take(ModelPolicy p,String lane,String project) {
        return p.authorize("personal",lane,"brief",new ObjectMapper().createObjectNode(),
            UUID.randomUUID().toString(),Set.of(project));
    }
    static void denied(ModelPolicy p,String lane,String project,String reason) {
        try(var slot=take(p,lane,project)) { throw new AssertionError("unexpected grant: "+lane+" "+project); }
        catch(ModelPolicy.Denied failure) {
            if(!reason.equals(failure.getMessage())) throw failure;
        }
    }
    public static void main(String[] args) {
        var impossible=policy("empty",3,100,1);
        denied(impossible,"question","new-project","spend");
        denied(impossible,"brief","new-project","spend");
        var first=policy("a",3,100,500);
        take(first,"question","p").close();
        denied(first,"question","p","quota-wait");
        var second=policy("b",3,1,10000);
        take(second,"question","other").close();
        denied(second,"question","another","quota-wait");
        var all=policy("c",3,100,50000);
        try(var b=take(all,"brief","a"); var d=take(all,"document","b")) {
            denied(all,"brief","c","busy");
            denied(all,"document","d","busy");
            try(var i=take(all,"question","e")) { denied(first,"question","f","busy"); }
        }
        var one=policy("d",1,100,50000);
        denied(one,"brief","g","busy");
        denied(one,"document","h","busy");
        take(one,"question","i").close();
        var two=policy("e",2,100,50000);
        try(var b=take(two,"brief","j")) {
            denied(two,"document","k","busy");
            take(two,"question","l").close();
        }
        System.out.println("capacity verified");
    }
}`)
    run('javac', ['-proc:none', '-cp', cp, '-d', '.', 'Capacity.java'])
    expect(run('java', ['-cp', cp, 'local.workspace.Capacity'])).toContain('capacity verified')
  } finally { await stop(redis) }
})

test('真实消费断点：事务已提交丢失偏移，重投确认后进程退出，重启仅发布一次', async ({ playwright }, info) => {
  test.skip(!process.env.BRIEF_ROCKETMQ_HOME, '需要隔离的 RocketMQ')
  test.setTimeout(210000)
  const db = database(info)
  const api = await playwright.request.newContext({ baseURL })
  const redis = startRedis(redisPort)
  const user = login()
  let calls = 0
  const provider = createServer(async (req, res) => {
    for await (const chunk of req) void chunk
    calls++
    res.end(JSON.stringify({ choices: [{ message: { content: '恢复后唯一结果' } }] }))
  })
  provider.listen(0, '127.0.0.1')
  await once(provider, 'listening')
  const url = 'http://127.0.0.1:' + provider.address().port + '/brief'
  const settings = { MANUAL_MODEL_URL: url, MANUAL_MODEL_GRANTS: url + '|test-model|personal|brief|1',
    BRIEF_GROUP: 'BriefTestConsumer', BRIEF_TOPIC: 'BriefTest', BRIEF_NAMESRV: namesrv }
  let app = db.start(), queue
  try {
    await register(api, user)
    await stop(app)
    // Prevent the independent runner from claiming until after the second crash.
    db.sql("alter table brief_job add constraint before_claim check (state <> 'claimed')")
    queue = broker(info, true)
    const log = () => readFileSync(info.outputPath('broker.log'), 'utf8')
    await expect.poll(log, { timeout: 22000 }).toContain('RocketMQ ready')
    const restart = async () => {
      app = db.start(settings)
      await expect.poll(async () => (await api.get('/projects.html').catch(() => null))?.status(), { timeout: 35000 }).toBe(200)
      expect((await api.post('/api/account-session', { data: user })).status()).toBe(200)
    }
    const crash = async () => {
      const dead = once(app, 'exit')
      app.kill('SIGKILL')
      await dead
      expect(db.sql("select count(*) from brief_job where state='ready'")).toMatch(/\n1\r?\n/)
      expect(db.sql('select count(*) from brief_received')).toMatch(/\n1\r?\n/)
      expect(calls).toBe(0)
    }
    await restart()
    const data = await scope(api)
    const response = await api.post(root + '/refresh', { data })
    expect(response.status()).toBe(202)
    const { jobId } = await response.json()
    await expect.poll(log, { timeout: 40000 }).toContain('Offset discarded 1')
    await crash()
    writeFileSync(info.outputPath('accept-offsets'), '')
    await restart()
    await expect.poll(log, { timeout: 65000 }).toContain('Offset saved 1')
    await crash()
    db.sql('alter table brief_job drop constraint before_claim')
    await restart()
    const status = async () => (await api.get(root + '/' + jobId)).json()
    await expect.poll(status, { timeout: 15000 }).toMatchObject({ state: 'complete', result: '恢复后唯一结果' })
    expect((await (await api.post(root + '/refresh', { data })).json()).jobId).toBe(jobId)
    expect(calls).toBe(1)
  } finally {
    await stop(app)
    if (queue) await stop(queue)
    await stop(redis)
    provider.closeAllConnections()
    provider.close()
    await api.dispose()
  }
  expect(db.sql("select count(*) from brief_job where state='complete' and attempts=1")).toMatch(/\n1\r?\n/)
})

test('模型已接收时取消并重启，保留结果不明和费用提示且不重发',async({playwright,browser},info)=>{
  test.skip(!process.env.BRIEF_ROCKETMQ_HOME,'需要本地 RocketMQ')
  test.setTimeout(180000)
  const db=database(info), user=login(), api=await playwright.request.newContext({baseURL})
  const redis=startRedis(redisPort)
  let calls=0, finish
  const held=new Promise(resolve=>{finish=resolve})
  const provider=createServer(async(req,res)=>{
    for await (const chunk of req) void chunk
    calls++
    await held
    res.end(JSON.stringify({choices:[{message:{content:calls===1?'迟到的结果':'新解读结果'}}]}))
  })
  provider.listen(0,'127.0.0.1')
  await once(provider,'listening')
  const url='http://127.0.0.1:'+provider.address().port+'/brief'
  const settings={MANUAL_MODEL_URL:url,MANUAL_MODEL_GRANTS:url+'|test-model|personal|brief|1',
    BRIEF_GROUP:'BriefTestConsumer',BRIEF_TOPIC:'BriefTest',BRIEF_NAMESRV:namesrv,MANUAL_MODEL_TIMEOUT:'35000'}
  let app,queue
  try {
    queue=broker(info)
    await expect.poll(()=>readFileSync(info.outputPath('broker.log'),'utf8'),{timeout:30000}).toContain('RocketMQ ready')
    app=db.start(settings)
    await register(api,user)
    const {id:project}=await (await api.post('/api/projects',{data:{name:'简报范围'}})).json()
    const {jobId}=await (await api.post(root+'/refresh',{data:await scope(api)})).json()
    const path=root+'/'+jobId
    await expect.poll(()=>calls,{timeout:50000}).toBe(1)
    expect((await api.post(path+'/cancel')).status()).toBe(200)
    await stop(app)
    finish()
    app=db.start(settings)
    await expect.poll(async()=> (await api.get('/projects.html').catch(()=>null))?.status(),{timeout:35000}).toBe(200)
    expect((await api.post('/api/account-session',{data:user})).status()).toBe(200)
    queue.stdin.write('D')
    await expect.poll(()=>readFileSync(info.outputPath('broker.log'),'utf8'),{timeout:18000}).toContain('Duplicate acknowledged')
    const status=await (await api.get(path)).json()
    expect(status).toMatchObject({jobId,state:'cancelled',billingUncertain:true,result:null})
    const restored=await api.get(root+'/current?window=today')
    expect(restored.status()).toBe(200)
    expect(await restored.json()).toEqual(status)
    expect((await api.get(root+'/current?window=today&topic=changes')).status()).toBe(204)
    expect((await api.get(root+'/current?window=today&topic=summary&project='+project)).status()).toBe(204)
    const jobs=await (await api.get('/api/workbench/jobs')).json()
    expect(JSON.stringify(jobs)).toContain('可能已计费')
    expect((await api.post('/api/workbench/jobs/'+jobId+'/retry',{data:{}})).status()).toBe(409)
    const page=await browser.newPage({storageState:await api.storageState()})
    const writes=[]
    page.on('request',req=>{
      if(req.url().includes(root) && req.method()!=='GET') writes.push(req.url())
    })
    try {
      await page.goto(baseURL+'/workbench/')
      await expect(page.getByText(/可能已计费/)).toBeVisible()
      await page.screenshot({path:info.outputPath('cancelled-charge.png')})
      await page.reload()
      await expect(page.getByText(/可能已计费/)).toBeVisible()
      await expect(page.getByText(/本次解读已取消/)).toBeVisible()
      await expect(page.getByRole('button',{name:'刷新解读'})).toBeEnabled()
      expect(writes).toEqual([])
      await page.route('**/briefs/refresh', route=>route.fulfill({status:503}))
      const refresh=page.getByRole('button',{name:'刷新解读'})
      await refresh.click()
      const check=page.getByRole('button',{name:'重新核对',exact:true})
      await expect(check).toBeVisible()
      await page.screenshot({path:info.outputPath('refresh-error.png')})
      await expect(page.getByText(/可能已计费/)).toBeVisible()
      await expect(refresh).toBeDisabled()
      await check.click()
      await expect(refresh).toBeEnabled()
      await expect(page.getByText(/可能已计费/)).toBeVisible()
      expect(writes).toHaveLength(1)
    } finally {await page.close()}
    expect(calls).toBe(1)

    // A new local responsibility changes the facts, with no change of membership or model policy.
    await stop(app)
    db.sql(`insert into delivery_task(id,project,repository,ticket,mr,environment,creator,owner_account)
      values('${randomUUID()}','${project}','sample',1,1,'test','${user.account}','${user.account}')`)
    app=db.start(settings)
    await expect.poll(async()=> (await api.get('/projects.html').catch(()=>null))?.status(),{timeout:35000}).toBe(200)
    expect((await api.post('/api/account-session',{data:user})).status()).toBe(200)
    const changed=await scope(api)
    expect(changed.factsRevision).not.toBe(status.factsRevision)
    expect(changed.accessRevision).toBe(status.accessRevision)
    const current=root+'/current?window=today'
    const warning=await api.get(current)
    expect(warning.status()).toBe(200)
    expect(await warning.json()).toEqual({previousBillingUncertain:true})
    expect((await api.post(root+'/refresh',{data:{...changed,visible:true}})).status()).toBe(409)
    expect((await api.get(root+'/current?window=week')).status()).toBe(204)
    const other=await playwright.request.newContext({baseURL})
    try {
      await register(other,login())
      expect((await other.get(current)).status()).toBe(204)
      expect((await other.get(path)).status()).toBe(404)
    } finally {await other.dispose()}
    expect((await api.post('/api/projects',{data:{name:'范围也改变'}})).status()).toBe(200)
    expect(await (await api.get(current)).json()).toEqual({previousBillingUncertain:true})
    const fresh=await browser.newPage({storageState:await api.storageState()})
    try {
      await fresh.goto(baseURL+'/workbench/')
      await expect(fresh.getByText(/此前.*可能已计费/)).toBeVisible()
      expect(calls).toBe(1)
      await fresh.getByRole('button',{name:'刷新解读'}).click()
      await expect(fresh.getByText('新解读结果')).toBeVisible({timeout:30000})
      const replacement=await (await api.get(current)).json()
      expect(replacement).toMatchObject({state:'complete',result:'新解读结果',billingUncertain:false,
        previousBillingUncertain:true})
      expect(replacement.jobId).not.toBe(jobId)
      await fresh.reload()
      await expect(fresh.getByText('新解读结果')).toBeVisible()
      await expect(fresh.getByText(/此前.*可能已计费/)).toBeVisible()
      await expect(fresh.getByText('迟到的结果')).toHaveCount(0)
      await fresh.screenshot({path:info.outputPath('replacement.png')})
      expect(calls).toBe(2)
    } finally {await fresh.close()}
  } finally {
    finish()
    if(app) await stop(app)
    if(queue) await stop(queue)
    await stop(redis)
    provider.closeAllConnections()
    provider.close()
    await api.dispose()
  }
})

test('外发中改变事实再断线，旧代次保留费用提示且不覆盖新结果，未外发的领取不误报', async ({ playwright }, info) => {
  test.skip(!process.env.BRIEF_ROCKETMQ_HOME, '需要本地 RocketMQ')
  test.setTimeout(180000)
  const db = database(info), user = login(), api = await playwright.request.newContext({ baseURL })
  const redis = startRedis(redisPort)
  let calls = 0, release
  const held = new Promise(resolve => { release = resolve })
  const provider = createServer(async (req, res) => {
    for await (const chunk of req) void chunk
    if (++calls === 1) {
      await held
      res.destroy()
    } else res.end(JSON.stringify({ choices: [{ message: { content: '新代次结果' } }] }))
  })
  provider.listen(0, '127.0.0.1')
  await once(provider, 'listening')
  const url = 'http://127.0.0.1:' + provider.address().port + '/brief'
  const settings = { MANUAL_MODEL_URL: url, MANUAL_MODEL_GRANTS: url + '|test-model|personal|brief|1',
    BRIEF_GROUP: 'BriefTestConsumer', BRIEF_TOPIC: 'BriefTest', MANUAL_MODEL_TIMEOUT: '35000' }
  const refresh = async data => (await api.post(root + '/refresh', { data })).json()
  const current = root + '/current?window=today'
  let app = db.start(settings), queue
  async function resume() {
    app = db.start({ ...settings, BRIEF_NAMESRV: namesrv })
    await expect.poll(async () => (await api.get('/projects.html').catch(() => null))?.status(),
      { timeout: 35000 }).toBe(200)
    expect((await api.post('/api/account-session', { data: user })).status()).toBe(200)
  }
  try {
    await register(api, user)
    const { id } = await (await api.post('/api/projects', { data: { name: '职责变更' } })).json()
    const task = randomUUID()
    await refresh(await scope(api, 'week'))
    await stop(app)
    // Isolate a claimed but unsent job, separate from the outbound job in the daily window.
    db.sql(`insert into delivery_task(id,project,repository,ticket,mr,environment,creator,owner_account)
      values('${task}','${id}','sample',1,1,'test','${user.account}','${user.account}');
      update brief_outbox set sent_at=1;
      update brief_job set state='claimed',execution_id='claimed-only',lease_until=${Date.now()+200000}`)
    queue = broker(info)
    await expect.poll(() => readFileSync(info.outputPath('broker.log'), 'utf8'), { timeout: 30000 }).toContain('RocketMQ ready')
    await resume()
    expect((await api.get(root + '/current?window=week')).status()).toBe(204)
    const original = await scope(api)
    const old = await refresh(original)
    await expect.poll(() => calls, { timeout: 40000 }).toBe(1)
    expect((await api.post('/api/workbench/todos/' + id + '/' + task, {
      data: { version: 0, term: 0, assignee: user.account, due: '2020-01-01' },
    })).status()).toBe(200)
    const changed = await scope(api)
    expect(changed.factsRevision).not.toBe(original.factsRevision)
    expect(changed.accessRevision).toBe(original.accessRevision)
    const pending = await api.get(current)
    expect(pending.status()).toBe(200)
    expect(await pending.json()).toEqual({ previousBillingUncertain: true })
    const replacement = await refresh(changed)
    expect(replacement.jobId).not.toBe(old.jobId)
    expect(replacement.previousBillingUncertain).toBe(true)
    release()
    const result = async () => (await api.get(current)).json()
    await expect.poll(async () => (await result()).state, { timeout: 25000 }).toBe('complete')
    expect(await (await api.get(root + '/' + old.jobId)).json()).toMatchObject({
      state: 'stale', result: null, billingUncertain: true,
    })
    const expected = { jobId: replacement.jobId, state: 'complete', result: '新代次结果',
      previousBillingUncertain: true, billingUncertain: false }
    expect(await result()).toMatchObject(expected)
    await stop(app)
    await resume()
    expect(await result()).toMatchObject(expected)
    expect(await refresh(changed)).toMatchObject(expected)
    expect(calls).toBe(2)
  } finally {
    release()
    await stop(app)
    if (queue) await stop(queue)
    await stop(redis)
    provider.closeAllConnections()
    provider.close()
    await api.dispose()
  }
})
