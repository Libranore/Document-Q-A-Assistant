import { test, expect } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'

const reviewedQuestions = (...questions) =>
  questions.map(question => createHash('sha256').update(question).digest('hex')).join(',')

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

import { createServer } from 'node:http'
import { once } from 'node:events'
import { startApp, stop } from './runtime-app.mjs'
import { startRedis } from './redis-server.mjs'

function sendManualAnswer(res, input) {
  const item = input.passages[0]
  const lines = [{ items: ['重试'] },
    { item: '重试', manualId: item.manualId, position: item.position, offset: item.offset, quote: '重试 3 次' },
    { done: true }].map(line => JSON.stringify(line)).join('\n')
  res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: lines }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n')
}

test('个人及项目实际出站、脱敏、拒绝、限额、超时和诊断隔离', async ({ playwright }) => {
  test.setTimeout(100000)
  const received = []
  const provider = createServer(async (req, res) => {
    let body = ''
    for await (const data of req) body += data
    const payload = JSON.parse(body)
    const input = JSON.parse(payload.messages[1].content)
    received.push(payload)
    if (input.question.includes('超时')) return
    if (input.task) return res.end(JSON.stringify({ choices: [{ message: {
      content: JSON.stringify({ topic: '值班', scope: '', intent: 'decision' }),
    } }], usage: { total_tokens: 42 } }))
    sendManualAnswer(res, input)
  })
  provider.listen(0, '127.0.0.1')
  await once(provider, 'listening')
  const url = 'http://127.0.0.1:' + provider.address().port + '/model'
  const redis = startRedis(18322)
  const secret = randomUUID()
  const approved = '2026-01-01T12:30:00Z 192.168.4.8 user@sample.test {"account":"ops-private"} 支付回调最多重试 3 次。'
  const app = startApp(18321, 18322, {
    MANUAL_MODEL_REVIEWED_QUESTIONS: reviewedQuestions('支付回调重试几次？','超时','并发','限额','额度未知'),
    MANUAL_MODEL_REVIEWED_TEXT: createHash('sha256').update('会话支付说明.md\0'+approved).digest('hex'),
    MANUAL_MODEL_URL: url, MANUAL_MODEL_GRANTS: url + '|test-model|personal|manual,log|1;' +
      url + '|test-model|projects|question|1;https://other.invalid|test-model|personal|code|1',
    MANUAL_MODEL_OPS_KEY: secret, MANUAL_MODEL_OUTPUT: '1024', MANUAL_MODEL_TIMEOUT: '1500',
    MANUAL_MODEL_CONCURRENCY: '1', DELIVERY_MODEL_LIMIT: '3', DELIVERY_MODEL_WINDOW_MS: '60000',
  })
  const api = await playwright.request.newContext({ baseURL: 'http://127.0.0.1:18321' })
  const ops = { headers: { 'X-Diagnostic-Key': secret } }
  try {
    await expect.poll(async () => (await api.get('/projects.html').catch(() => null))?.status(), { timeout: 25000 }).toBe(200)
    await register(api)
    const id = await upload(api, null, approved)
    const ask = async question => {
      const result = await api.post('/api/questions', { data: { question, manualIds: [id], draft: '草稿不可发送' } })
      expect(result.status()).toBe(200)
      return (await result.text()).trim().split('\n').map(s => JSON.parse(s))
    }
    const result = await ask('支付回调重试几次？')
    expect(result.at(-1).type).toBe('complete')
    expect(received[0]).toMatchObject({ max_tokens: 1024 })
    expect(JSON.stringify(received)).not.toMatch(/192\.168|user@sample|ops-private|草稿不可发送/)
    const conversation = '/api/conversations/' + result[0].conversationId
    const [turn] = await (await api.get(conversation)).json()
    const trace = '/api/diagnostics/turns/' + turn.id
    expect((await api.get(trace)).status()).toBe(403)
    const diagnostics = await (await api.get(trace, ops)).json()
    expect(diagnostics[0]).toMatchObject({
      model: 'test-model', outcome: 'complete', calls: 1, scene: 'manual', versions: { policy: 'outbound-2' },
    })
    expect(diagnostics[0].references).toHaveLength(1)
    expect(JSON.stringify(diagnostics)).not.toMatch(/重试几次|生产日志|user@sample|test-only/)
    for (const q of ['密码：DEMO123', 'Token=example', '未提交草稿：不要外发', 'public class Demo {}', 'select private_field from staff', '密码是 DEMO123', 'Token abcdef0123']) {
      expect((await ask(q)).at(-1).type).toBe('error')
    }
    expect(received).toHaveLength(1)
    const project = await post(api, '/api/projects', { name: '诊断组' })
    const root = '/api/projects/' + project.id
    await post(api, root + '/documents', { filename: '排班.md', text: '值班安排在周六。' })
    await post(api, root + '/repository', { repository: 'team/collab' })
    await post(api, root + '/connection', { token: 'full-' + randomUUID().slice(0, 8) })
    const projectAsk = question => post(api, root + '/questions', { question })
    const denied = await projectAsk('值班安排 password=example')
    expect(denied.run.calls).toBe(0)
    expect(denied.answer).toContain('周六')
    const normal = await projectAsk('值班安排是什么？')
    expect(normal.run.calls).toBe(1)
    expect(received).toHaveLength(2)
    expect(JSON.stringify(received[1])).not.toMatch(/example|周六/)
    const projectTrace = '/api/diagnostics/turns/' + normal.id
    expect((await api.get(projectTrace)).status()).toBe(403)
    expect((await (await api.get(projectTrace, ops)).json())[0]).toMatchObject({
      calls: 1, tokens: 42, scene: 'project', versions: { policy: 'outbound-1' },
    })
    const slow = ask('超时')
    await expect.poll(() => received.length).toBe(3)
    async function blocked(question, outcome) {
      const events = await ask(question)
      expect(events.at(-1).type).toBe('error')
      const [saved] = await (await api.get('/api/conversations/' + events[0].conversationId)).json()
      expect((await (await api.get('/api/diagnostics/turns/' + saved.id, ops)).json())[0]).toMatchObject({
        outcome, scene: 'manual', versions: { policy: 'outbound-2' },
      })
    }
    await blocked('并发', 'busy')
    expect((await slow).at(-1).type).toBe('error')
    await blocked('限额', 'quota-wait')
    await stop(redis)
    await blocked('额度未知', 'quota-unavailable')
    expect(received).toHaveLength(3)
    expect((await api.get(conversation)).status()).toBe(200)
  } finally {
    provider.closeAllConnections()
    provider.close()
    await api.dispose()
    await stop(app)
    await stop(redis)
  }
})

test('精确项目许可、上下文与支出上限各自生效，直接上线问答保留零调用记录', async ({ playwright }, info) => {
  test.setTimeout(110000)
  const api = await playwright.request.newContext({ baseURL: 'http://127.0.0.1:18323' })
  const redis = startRedis(18324)
  const secret = randomUUID()
  const settings = {
    DELIVERY_JDBC_URL: 'jdbc:h2:file:' + info.outputPath('limits').replaceAll('\\', '/') + ';MODE=PostgreSQL;WRITE_DELAY=0',
    MANUAL_MODEL_OPS_KEY: secret, DELIVERY_MODEL_LIMIT: '100',
  }
  let app = startApp(18323, 18324, settings)
  const ready = () => expect.poll(async () => (await api.get('/projects.html').catch(() => null))?.status(),
    { timeout: 30000 }).toBe(200)
  const diagnostics = async key => (await (await api.get('/api/diagnostics/turns/' + key,
    { headers: { 'X-Diagnostic-Key': secret } })).json())[0]
  const login = { account: 'scope-' + randomUUID(), password: 'synthetic-only' }
  try {
    await ready()
    await post(api, '/api/accounts', login)
    const repo = 'delivery/trace-' + randomUUID().replaceAll('-', '')
    const release = '/api/projects/' + (await post(api, '/api/projects', { name: '核对' })).id
    await post(api, release + '/repository', { repository: repo })
    await post(api, release + '/connection', { token: 'full-' + repo })
    expect((await api.post('http://127.0.0.1:18173/delivery-stage', { params: { repo, stage: 'passed' } })).ok()).toBeTruthy()
    await post(api, release + '/tasks', { issue: 17, mr: 8, environment: 'production' })
    const answer = await post(api, release + '/questions', { question: '上线了吗？', scope: { mr: 8 } })
    const direct = await diagnostics(answer.id)
    expect(direct).toMatchObject({
      calls: 0, outcome: 'complete', scene: 'release', versions: { policy: 'outbound-1' },
    })
    expect(direct.references.length).toBeGreaterThan(0)
    const projects = []
    for (const name of ['允许', '拒绝', '支出']) {
      const { id } = await post(api, '/api/projects', { name })
      projects.push(id)
      const root = '/api/projects/' + id
      await post(api, root + '/documents', { filename: '排班.md', text: '值班安排在周六。' })
      await post(api, root + '/repository', { repository: 'team/collab' })
      await post(api, root + '/connection', { token: 'full-' + randomUUID().slice(0, 8) })
    }
    await stop(app)
    const prefix = 'http://127.0.0.1:18082/v1/chat/completions|test-model|'
    app = startApp(18323, 18324, { ...settings, MANUAL_MODEL_CONTEXT: '1200', MANUAL_MODEL_SPEND: '10000',
      MANUAL_MODEL_GRANTS: prefix + projects[0] + '|question|1;' + prefix + projects[2] + '|question|500' })
    await ready()
    await post(api, '/api/account-session', login)
    for (const [index, expected] of [[0, 'model-complete'], [1, 'policy'], [2, 'spend'], [0, 'context']]) {
      const question = '值班安排是什么？' + (expected === 'context' ? '长'.repeat(450) : '')
      const chat = await post(api, '/api/projects/' + projects[index] + '/questions', { question })
      expect(chat.run.calls).toBe(expected === 'model-complete' ? 1 : 0)
      expect((await diagnostics(chat.id)).stages.map(s => s.stage)).toContain(expected)
    }
  } finally {
    await api.dispose()
    await stop(app)
    await stop(redis)
  }
})

test('Compose 将服务端的许可、手册和问题审核清单传入应用，默认均为空', () => {
  const compose=readFileSync('compose.yaml','utf8').replaceAll('\r','')
  const app=compose.match(/^  app:\n((?:    .*\n)+)/m)?.[1]
  const env=app?.match(/^    environment:\n((?:      .*\n)+)/m)?.[1]
  expect(env).toBeDefined()
  for(const key of ['MANUAL_MODEL_GRANTS','MANUAL_MODEL_REVIEWED_TEXT','MANUAL_MODEL_REVIEWED_QUESTIONS']) {
    const entries=env.split('\n').filter(line=>line.startsWith('      '+key+':'))
    expect(entries).toEqual(['      '+key+': ${'+key+':-}'])
  }
})

test('手册按经审核的原文分级，未分级片段须同时许可代码，拒发仍可读本地原文',async({playwright})=>{
  test.setTimeout(120000)
  const normal='支付回调最多重试 3 次。'
  const unknown='支付回调最多重试 3 次。\nif retry_count < 3:\n    retry_count += 1'
  const hash=createHash('sha256').update('会话支付说明.md\0'+normal).digest('hex')
  const calls=[]
  const provider=createServer(async(req,res)=>{
    let body=''
    for await(const part of req) body+=part
    calls.push(JSON.parse(JSON.parse(body).messages[1].content))
    res.end('data: [DONE]\n\n')
  })
  provider.listen(0,'127.0.0.1')
  await once(provider,'listening')
  const url='http://127.0.0.1:'+provider.address().port+'/model'
  const redis=startRedis(21322)
  try {
    for (const [grants,reviewed] of [['manual',''],['manual',hash],['manual,code',hash]]) {
      const app=startApp(21321,21322,{MANUAL_MODEL_URL:url,MANUAL_MODEL_GRANTS:url+'|test-model|personal|'+grants+'|1',
        MANUAL_MODEL_REVIEWED_QUESTIONS:reviewedQuestions('支付回调重试几次？'),MANUAL_MODEL_REVIEWED_TEXT:reviewed})
      const api=await playwright.request.newContext({baseURL:'http://127.0.0.1:21321'})
      try {
        await expect.poll(async()=> (await api.get('/projects.html').catch(()=>null))?.status(),{timeout:40000}).toBe(200)
        await register(api)
        const ask=async id=>{
          const response=await api.post('/api/questions',{data:{question:'支付回调重试几次？',manualIds:[id],classification:'text'}})
          expect(response.status()).toBe(200)
          return response.text()
        }
        const id=await upload(api,null,normal)
        const before=calls.length
        const answer=await ask(id)
        if(!reviewed) {
          expect(answer).toContain('外发许可')
          expect(calls).toHaveLength(before)
          continue
        }
        expect(calls).toHaveLength(before+1)
        await upload(api,id,unknown)
        const result=await ask(id)
        expect(calls).toHaveLength(before+(grants==='manual'?1:2))
        if(grants==='manual') expect(result).toContain('外发许可')
        else expect(JSON.stringify(calls.at(-1))).toContain('retry_count')
        const source=await api.get('/api/manuals/'+id+'/versions/2/source')
        expect((await source.json()).text).toBe(unknown)
      } finally {await api.dispose();await stop(app)}
    }
  } finally {provider.close();await stop(redis)}
})

test('首轮问题须独立审核，普通手册许可不外发无围栏代码或未审核历史', async ({ playwright }) => {
  test.setTimeout(120000)
  const manual = '支付回调最多重试 3 次。'
  const question = '支付回调重试几次？'
  const english = 'How many retries for 支付回调?'
  const snippets = [
    'if retry_count < 3:\n    retry_count += 1',
    'for retries < 3 { retries++ }',
    'echo retry',
    'puts "retry"',
    '重试次数++',
  ].map(source => question + '\n' + source)
  const received = []
  const provider = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const input = JSON.parse(JSON.parse(body).messages[1].content)
    received.push(input)
    sendManualAnswer(res, input)
  })
  provider.listen(0, '127.0.0.1')
  await once(provider, 'listening')
  const url = 'http://127.0.0.1:' + provider.address().port + '/model'
  const redis = startRedis(21324)
  try {
    for (const [grants, approved] of [
      ['manual', ''], ['manual', reviewedQuestions(question, english)], ['manual,code', ''],
    ]) {
      const code = grants.includes('code')
      const app = startApp(21323, 21324, {
        MANUAL_MODEL_URL: url, MANUAL_MODEL_GRANTS: url + '|test-model|personal|' + grants + '|1',
        MANUAL_MODEL_REVIEWED_TEXT: createHash('sha256').update('会话支付说明.md\0' + manual).digest('hex'),
        MANUAL_MODEL_REVIEWED_QUESTIONS: approved,
        DELIVERY_MODEL_LIMIT: '100',
      })
      const api = await playwright.request.newContext({ baseURL: 'http://127.0.0.1:21323' })
      try {
        await expect.poll(async () => (await api.get('/projects.html').catch(() => null))?.status(),
          { timeout: 40000 }).toBe(200)
        await register(api)
        const id = await upload(api, null, manual)
        const ask = async (text, conversationId) => {
          const response = await api.post('/api/questions', { data: {
            question: text, manualIds: [id], conversationId, classification: 'text', reviewed: true,
          } })
          expect(response.status()).toBe(200)
          return (await response.text()).trim().split('\n').map(line => JSON.parse(line))
        }
        const initialCount = received.length
        const first = await ask(question)
        if (!approved && !code) {
          expect(first.at(-1).message).toContain('外发许可')
          expect(received).toHaveLength(initialCount)
          continue
        }
        expect(first.at(-1).type).toBe('complete')
        expect(received.at(-1)).toMatchObject({ question, history: [] })
        expect((await ask(english)).at(-1).type).toBe('complete')
        expect(received.at(-1).question).toBe(english)
        const before = received.length
        const follow = await ask(question, first[0].conversationId)
        expect(follow.at(-1).type).toBe(code ? 'complete' : 'error')
        if (code) expect(received.at(-1).history[0].question).toBe(question)
        else expect(received).toHaveLength(before)
        const inputs = [...snippets, question + ' ', '支付回调重试次数是多少？']
        const start = received.length
        const outcomes = []
        for (const text of inputs) outcomes.push((await ask(text)).at(-1).type)
        const sent = received.slice(start).map(payload => payload.question)
        expect(sent).toEqual(code ? inputs : [])
        expect(outcomes).toEqual(inputs.map(() => code ? 'complete' : 'error'))
        const count = received.length
        expect((await ask('支付回调密码：DEMO')).at(-1).message).toContain('外发许可')
        expect(received).toHaveLength(count)
        console.log({ grants, approvedQuestions: approved ? 2 : 0, unreviewedSent: sent.length, historySent: before < start })
      } finally { await api.dispose(); await stop(app) }
    }
  } finally { provider.close(); await stop(redis) }
})

test('策略层独立检查首轮问题和历史，已审手册标记只覆盖手册', async ({}, info) => {
  test.setTimeout(60000)
  const { execFileSync } = await import('node:child_process')
  const { resolve, delimiter } = await import('node:path')
  const jar = resolve(process.env.MANUAL_TEST_JAR || 'target/manual-workspace-0.1.0.jar')
  const run = (cmd, ...args) => execFileSync(cmd, args, { cwd: info.outputDir, encoding: 'utf8', windowsHide: true })
  const redis = startRedis(25737)
  try {
    info.outputPath('BOOT-INF')
    run('jar', 'xf', jar, 'BOOT-INF/classes', 'BOOT-INF/lib')
    const cp = ['.', 'BOOT-INF/classes', 'BOOT-INF/lib/*'].join(delimiter)
    run('javac', '-proc:none', '-cp', cp, '-d', '.', resolve('tests/ManualPolicyExamples.java'))
    expect(run('java', '-cp', cp, 'local.workspace.ManualPolicyExamples', '25737')).toContain('rejected 7 unreviewed payloads')
  } finally { await stop(redis) }
})
