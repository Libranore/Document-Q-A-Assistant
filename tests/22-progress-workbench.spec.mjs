import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { startApp, stop } from './runtime-app.mjs'

async function post(api, path, data) {
  const response = await api.post(path, { data })
  expect(response.status()).toBe(200)
  return response.json()
}

const register = api => post(api, '/api/accounts', { account: 'progress-' + randomUUID(), password: 'synthetic-only' })
async function upload(api, original = '', name = '支付回调.md') {
  const response = await api.post('/api/manuals' + (original ? '/' + original + '/versions' : ''), {
    multipart: { file: {
      name, mimeType: 'text/markdown', buffer: Buffer.from('支付回调最多重试 3 次。'),
    } },
  })
  expect(response.status()).toBe(201)
  const { id } = await response.json()
  await expect.poll(async () => (await (await api.get('/api/manuals/' + id)).json())
    .latestAvailableVersion?.number, { timeout: 12000 }).toBe(original ? 2 : 1)
  return id
}
const question = '支付回调重试次数、重试间隔？渐进完成' + randomUUID()

test('个人引用先持久化，按轮停止后拒绝迟到事件，重试只允许原版本', async ({ page, request }) => {
  const api = page.request
  await register(api)
  await register(request)
  const manual = await upload(api)
  const stream = api.post('/api/questions', { data: { question, manualIds: [manual] } })
  const conversations = '/api/conversations'
  await expect.poll(async () => (await (await api.get(conversations)).json()).length).toBe(1)
  const [entry] = await (await api.get(conversations)).json()
  const read = async () => (await (await api.get(conversations + '/' + entry.id)).json())[0]
  await expect.poll(async () => (await read()).events.length).toBe(2)
  const running = await read()
  expect(running.status).toBe('RUNNING')
  expect(running.events.map(e => [e.turnId, e.sequence])).toEqual([[running.id, 0], [running.id, 1]])
  const stop = conversations + '/' + entry.id + '/turns/' + running.id + '/stop'
  expect((await request.post(stop)).status()).toBe(404)
  expect((await api.post(stop)).status()).toBe(200)
  const stopped = await read()
  expect(stopped).toEqual({ ...running, status: 'STOPPED' })
  const sent = (await (await stream).text()).trim().split('\n').map(line => JSON.parse(line))
  expect(sent).toEqual(stopped.events)
  expect(await read()).toEqual(stopped)
  await upload(api, manual)
  const retry = await api.post('/api/questions', { data: {
    question, manualIds: [manual], conversationId: entry.id, retryOf: running.id,
  } })
  expect(retry.status()).toBe(409)
  const next = { question: '支付回调最多重试几次？', manualIds: [manual], conversationId: entry.id, afterTurn: running.id }
  expect((await api.post('/api/questions', { data: next })).status()).toBe(200)
  expect((await api.post('/api/questions', { data: next })).status()).toBe(409)
  expect(await (await api.get(conversations + '/' + entry.id)).json()).toHaveLength(2)
})

const hold = 'http://127.0.0.1:18082/hold-history'
async function projectSetup(api) {
  await register(api)
  const key = randomUUID().slice(0, 8)
  const { id } = await post(api, '/api/projects', { name: '调查进度' })
  const root = '/api/projects/' + id
  await post(api, root + '/repository', { repository: 'team/collab' })
  await post(api, root + '/connection', { token: 'full-' + key })
  return { id, root, question: '财务核对暗号写了什么？' + key }
}

test('项目停止撤销执行租约，旧步骤不能写回，重复重试只创建一个同范围新轮次', async ({ page, request }) => {
  test.setTimeout(60000)
  const api = page.request
  const { root, question } = await projectSetup(api)
  const other = await register(request)
  await post(api, root + '/members', { account: other.account })
  await post(request, root + '/accept', {})
  await api.put(hold, { data: { question } })
  try {
    const chat = await post(api, root + '/questions?background=true', { question, scope: { branch: 'main' } })
    const url = root + '/conversations/' + chat.id
    const read = async path => (await (await api.get(path)).json())
    await expect.poll(async () => (await read(url)).run.calls, { timeout: 15000 }).toBe(1)
    expect((await request.post(url + '/stop')).status()).toBe(404)
    const before = await read(url)
    const result = await post(api, url + '/stop', {})
    expect(result.run.status).toBe('stopped')
    const stream = await (await api.get(url + '/events', { timeout: 5000 })).text()
    expect(stream).toContain('stopped')
    expect(stream).not.toContain('银杏')
    expect((await post(api, url + '/resume', {})).run.status).toBe('stopped')
    await api.delete(hold, { data: { question } })
    const retries = await Promise.all([post(api, url + '/retry', {}), post(api, url + '/retry', {})])
    expect(retries[0].id).not.toEqual(chat.id)
    expect(retries[1].id).toEqual(retries[0].id)
    const next = root + '/conversations/' + retries[0].id
    await expect.poll(async () => (await read(next)).run.status, { timeout: 15000 }).toBe('complete')
    expect(await read(next)).toMatchObject({ question, previousId: chat.id, scope: before.scope, run: { calls: 1 } })
    expect((await read(url)).run).toEqual(result.run)
    expect((await read(root + '/conversations?history=true'))).toHaveLength(2)
    const usage = () => read('/api/workbench/usage?group=conversation')
    await expect.poll(async () => (await usage()).totals).toMatchObject({ calls: 2, retries: 1 })
    const billed = await usage()
    expect(billed.groups.find(g => g.key === chat.id).totals).toMatchObject({ calls: 2, retries: 1 })
    expect((await api.delete(next)).status()).toBe(200)
    const deleted = await usage()
    expect(deleted.totals).toEqual(billed.totals)
    for (const id of [chat.id, retries[0].id]) expect(JSON.stringify(deleted)).not.toContain(id)
  } finally { await api.delete(hold, { data: { question } }) }
})

test('个人页面跨块去重，流断开回读后停止、原范围重试和排队分轮', async ({ page }, info) => {
  test.setTimeout(45000)
  await register(page.request)
  await upload(page.request)
  // Split actual NDJSON inside a UTF-8 character, repeat one event, then break only the subscription.
  await page.addInitScript(() => {
    const normal = window.fetch
    let split = true
    window.fetch = async (...args) => {
      const response = await normal(...args)
      if (!split || args[0] !== '/api/questions') return response
      split = false
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
      return new Response(new ReadableStream({
        async start(controller) {
          let data = ''
          while (data.split('\n').length < 3) {
            const result = await reader.read()
            if (result.done) break
            data += result.value
          }
          const [scope, first] = data.split('\n')
          const bytes = new TextEncoder().encode(scope + '\n' + first + '\n' + first + '\n')
          const cut = bytes.findIndex(b => b >= 128) + 1
          controller.enqueue(bytes.slice(0, cut))
          controller.enqueue(bytes.slice(cut))
          await new Promise(resolve => setTimeout(resolve, 150))
          controller.close()
          await reader.cancel()
        },
      }))
    }
  })
  await page.goto('/workbench/')
  await page.getByRole('link', { name: '个人问答' }).click()
  await page.getByLabel(/支付回调.md/).check()
  const input = page.getByLabel('你的问题')
  const button = name => page.getByRole('button', { name, exact: true })
  const current = page.getByRole('region', { name: '当前会话' })
  await page.request.put(hold, { data: { question } })
  try {
    await input.fill(question)
    await button('发送问题').click()
    await expect(current.getByText('最多重试 3 次')).toHaveCount(1)
    await expect(page.getByText(/断线.*回读/)).toBeVisible()
    await button('停止回答').click()
    await expect(current).toContainText('已停止')
    await button('按原范围重试').click()
    await expect(button('停止回答')).toBeEnabled()
    await input.fill('支付回调最多几次？')
    await button('排队发送').click()
    await input.fill('暂留在草稿中')
    await page.screenshot({ path: info.outputPath('personal-queue.png') })
  } finally { await page.request.delete(hold, { data: { question } }) }
  await expect(current.locator('article')).toHaveCount(3, { timeout: 12000 })
  await expect(current.getByText('最多重试 3 次')).toHaveCount(3)
  await expect(input).toHaveValue('暂留在草稿中')
  const [entry] = await (await page.request.get('/api/conversations')).json()
  const turns = await (await page.request.get('/api/conversations/' + entry.id)).json()
  expect(turns.map(t => t.status)).toEqual(['STOPPED', 'COMPLETE', 'COMPLETE'])
  expect(turns.map(t => t.question)).toEqual([question, question, '支付回调最多几次？'])
})

test('项目 SSE 断流后先回读，保留输入，停止后按新条件另开一轮', async ({ page }, info) => {
  test.setTimeout(60000)
  const api = page.request
  const { root, id, question } = await projectSetup(api)
  const follow = '隔离的新条件'
  await post(api, root + '/documents', { filename: '新条件.md', text: '隔离的新条件为周六值班。' })
  await api.put(hold, { data: { question } })
  try {
    const chat = await post(api, root + '/questions?background=true', { question })
    const url = root + '/conversations/' + chat.id
    await expect.poll(async () => (await (await api.get(url)).json()).run.calls, { timeout: 15000 }).toBe(1)
    let streams = 0
    let reconciled = false
    await page.route('**' + url + '/events', route => { streams++; return route.abort() })
    page.on('request', request => {
      if (streams && request.url().endsWith(url)) reconciled = true
    })
    await page.goto('/workbench/p/' + id)
    await page.getByRole('link', { name: '项目问答' }).click()
    const button = name => page.getByRole('button', { name, exact: true })
    await button(question).click()
    await expect.poll(() => reconciled, { timeout: 4000 }).toBe(true)
    await expect(page.getByText(/进度连接中断/)).toBeVisible()
    await expect(page.getByRole('article')).not.toContainText('%')
    await page.getByLabel('你的问题').fill(follow)
    await page.getByLabel('问答仓库').selectOption('0')
    await page.screenshot({ path: info.outputPath('project-reconnect.png') })
    await button('停止并重新生成').click()
    await expect(page.getByRole('article')).toContainText('本地资料', { timeout: 15000 })
    await expect(page.getByRole('article')).toContainText('周六值班')
    await expect(page.getByRole('article')).not.toContainText('银杏')
    await button('查看上一轮').click()
    await expect(page.getByRole('article')).toContainText('已停止')
    expect((await (await api.get(url)).json()).run.status).toBe('stopped')
    expect(streams).toBe(1)
  } finally { await api.delete(hold, { data: { question } }) }
})

test('离开页面不会停止，应用重启将未完成轮次标记中断，引用仍定位首版', async ({ browser }, info) => {
  test.setTimeout(100000)
  const page = await browser.newPage({ baseURL: 'http://127.0.0.1:18422' })
  const api = page.request
  const member = { account: 'restart-' + randomUUID(), password: 'synthetic-only' }
  const env = {
    DELIVERY_JDBC_URL: 'jdbc:h2:file:' + info.outputPath('personal') + ';MODE=PostgreSQL;WRITE_DELAY=0',
    DELIVERY_DB_USER: '', DELIVERY_DB_PASSWORD: '', DELIVERY_MODEL_LIMIT: '1000',
  }
  let app
  async function launch() {
    if (app) await stop(app)
    app = startApp(18422, 18174, env)
    await expect.poll(async () => (await api.get('/projects.html').catch(() => null))?.status(),
      { timeout: 30000 }).toBe(200)
  }
  try {
    await launch()
    await post(api, '/api/accounts', member)
    await upload(api)
    const visit = async () => {
      await page.goto('/workbench/')
      await page.getByRole('link', { name: '个人问答' }).click()
    }
    await visit()
    await page.getByLabel(/支付回调.md/).check()
    const slow = question + '慢速'
    await page.getByLabel('你的问题').fill(slow)
    await page.getByRole('button', { name: '发送问题' }).click()
    await expect(page.getByText('最多重试 3 次')).toBeVisible()
    await page.goto('about:blank')
    const [entry] = await (await api.get('/api/conversations')).json()
    const read = async () => (await (await api.get('/api/conversations/' + entry.id)).json())[0]
    const running = await read()
    expect(running.status).toBe('RUNNING')
    await launch()
    await post(api, '/api/account-session', member)
    expect(await read()).toEqual({ ...running, status: 'INTERRUPTED' })
    await visit()
    await page.getByRole('button', { name: slow }).click()
    await expect(page.getByText(/回答已中断/)).toBeVisible()
    await page.getByRole('button', { name: /支付回调.md · V1/ }).click()
    await expect(page.locator('mark')).toHaveText('最多重试 3 次')
  } finally {
    if (app) await stop(app)
    await page.close()
  }
})

test('项目停止后撤销仓库访问，原范围重试不能改查不同来源', async ({ page }) => {
  test.setTimeout(45000)
  const api = page.request
  const { root, question } = await projectSetup(api)
  await api.put(hold, { data: { question } })
  try {
    const chat = await post(api, root + '/questions?background=true', { question })
    const url = root + '/conversations/' + chat.id
    await expect.poll(async () => (await (await api.get(url)).json()).run.calls, { timeout: 15000 }).toBe(1)
    expect((await (await api.get(url)).json()).answer).toContain('银杏')
    await post(api, url + '/stop', {})
    await api.delete(root + '/connection')
    expect((await api.post(url + '/retry', { data: {} })).status()).toBe(409)
    expect(await (await api.get(root + '/conversations?history=true')).json()).toHaveLength(1)
  } finally { await api.delete(hold, { data: { question } }) }
})

for (const competing of [false, true]) test(competing
  ? '另一标签页同文异手册的回答不能清除排队问题'
  : '助手排队后切换页面，回读原轮并且只发送一次下一问', async ({ page }) => {
  test.setTimeout(50000)
  let checking = false
  let release
  const wait = new Promise(resolve => { release = resolve })
  const api = page.request
  await register(api)
  await upload(api)
  await page.goto('/workbench/')
  const button = name => page.getByRole('button', { name, exact: true })
  await button('打开助手').click()
  await page.getByLabel(/支付回调.md/).check()
  const input = page.getByLabel('向助手提问')
  const next = '支付回调最多几次？'
  const first = '支付回调最多重试多少次？' + randomUUID()
  await api.put(hold, { data: { question: first } })
  try {
    await input.fill(first)
    await button('发送问题').click()
    await expect(button('停止回答')).toBeEnabled()
    await input.fill(next)
    await button('排队发送').click()
    await page.getByRole('link', { name: '个人资料', exact: true }).click()
    await expect(page.getByRole('main')).toContainText('个人资料')
    await expect(page.getByText(/已排队/)).toContainText(next)
    await expect(button('停止回答')).toBeEnabled()
    await page.route('**/api/manuals', async route => {
      checking = true
      await wait
      await route.continue().catch(() => {})
    }, { times: 1 })
  } finally { await api.delete(hold, { data: { question: first } }) }
  try {
    await expect.poll(() => checking, { timeout: 12000 }).toBe(true)
    if (competing) {
      const other = await page.context().newPage()
      const manual = await upload(other.request, '', '另一手册.md')
      const [entry] = await (await other.request.get('/api/conversations')).json()
      const posted = await other.request.post('/api/questions', {
        data: { question: next, conversationId: entry.id, manualIds: [manual] },
      })
      expect(posted.status()).toBe(200)
      await other.close()
    }
    await page.goBack()
    await expect(page.getByRole('main')).toContainText('个人简报')
  } finally { release() }
  if (competing) {
    await expect(input).toHaveValue(next)
    await expect(page.getByRole('alert')).toContainText('排队问题未发送')
  }
  const [entry] = await (await api.get('/api/conversations')).json()
  await expect.poll(async () => (await (await api.get('/api/conversations/' + entry.id)).json())
    .map(turn => [turn.question, turn.status]), { timeout: 18000 }).toEqual([[first, 'COMPLETE'], [next, 'COMPLETE']])
})

for (const mode of ['EOF', '断流', '补到 1']) test('个人流 0、2、重复 2 后' + mode + '，只回读同一轮一次引用', async ({ page }) => {
  const api = page.request
  await register(api)
  await upload(api)
  const data = { question: '支付回调最多重试几次？' + randomUUID() }
  const counter = 'http://127.0.0.1:18082/manual-call-count'
  await api.put(counter, { data })
  let sends = 0
  const reads = []
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (path === '/api/questions') sends++
    if (path.startsWith('/api/conversations/') && request.method() === 'GET') reads.push(path)
  })
  // Keep the real persisted response. Only alter delivery to this browser.
  await page.addInitScript(mode => {
    const normal = window.fetch
    window.fetch = async (...args) => {
      const response = await normal(...args)
      if (args[0] !== '/api/questions' || !response.ok) return response
      const lines = (await response.text()).trim().split('\n')
      const events = lines.map(line => JSON.parse(line))
      window.deliveredTurn = events[0].turnId
      window.sentSequence = []
      return new Response(new ReadableStream({
        start(controller) {
          function send(index) {
            window.sentSequence.push(events[index].sequence)
            controller.enqueue(new TextEncoder().encode(lines[index] + '\n'))
          }
          send(0)
          send(2)
          send(2)
          window.finishStream = () => {
            if (mode === '断流') controller.error(new Error('流中断'))
            else {
              if (mode === '补到 1') send(1)
              controller.close()
            }
          }
        },
      }))
    }
  }, mode)
  try {
    await page.goto('/workbench/')
    await page.getByRole('link', { name: '个人问答' }).click()
    await page.getByLabel(/支付回调.md/).check()
    await page.getByLabel('你的问题').fill(data.question)
    await page.getByRole('button', { name: '发送问题' }).click()
    const current = page.getByRole('region', { name: '当前会话' })
    await expect(current).toContainText('本轮范围')
    await expect(current).toContainText('正在查找手册')
    await expect(current).not.toContainText('最多重试 3 次')
    expect(await page.evaluate(() => window.sentSequence)).toEqual([0, 2, 2])
    await page.evaluate(() => window.finishStream())
    const [entry] = await (await api.get('/api/conversations')).json()
    const path = '/api/conversations/' + entry.id
    await expect.poll(() => reads).toContain(path)
    await expect(current.locator('article')).toHaveCount(1)
    await expect(current.getByText('最多重试 3 次')).toHaveCount(1)
    await expect(current).not.toContainText('正在查找手册')
    const turns = await (await api.get(path)).json()
    expect(turns).toMatchObject([{ id: await page.evaluate(() => window.deliveredTurn), status: 'COMPLETE' }])
    expect(turns[0].events.map(e => e.sequence)).toEqual([0, 1, 2])
    if (mode === '补到 1') expect(await page.evaluate(() => window.sentSequence)).toEqual([0, 2, 2, 1])
    await current.getByRole('button', { name: /支付回调.md · V1/ }).click()
    await expect(page.locator('mark')).toHaveText('最多重试 3 次')
    expect(sends).toBe(1)
    expect(await (await api.post(counter, { data })).json()).toEqual({ calls: 1 })
  } finally {
    await api.delete(counter, { data })
  }
})

test('缺号期间停止，迟到的 1 和重复终态不得覆盖已停止的轮次', async ({ page }) => {
  const api = page.request
  await register(api)
  await upload(api)
  const data = { question: '支付回调重试次数、重试间隔？' + randomUUID() }
  const counter = 'http://127.0.0.1:18082/manual-call-count'
  await api.put(counter, { data })
  await api.put(hold, { data })
  let sends = 0
  page.on('request', request => {
    if (request.url().endsWith('/api/questions')) sends++
  })
  await page.addInitScript(() => {
    const normal = window.fetch
    window.fetch = async (...args) => {
      const response = await normal(...args)
      if (args[0] !== '/api/questions' || !response.ok) return response
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
      let text = ''
      while (text.split('\n').length < 3) {
        const result = await reader.read()
        if (result.done) throw new Error('引用事件未到达')
        text += result.value
      }
      const [scope, first] = text.split('\n')
      // The model remains paused after the first stored quote. Simulate a buffered terminal event.
      const end = JSON.stringify({ type: 'complete', sequence: 2, turnId: JSON.parse(scope).turnId, missing: ['迟到结果'] })
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode([scope, end, end, ''].join('\n')))
          window.deliverAfterStop = () => {
            controller.enqueue(new TextEncoder().encode([first, end, ''].join('\n')))
            controller.close()
          }
        },
      }))
    }
  })
  try {
    await page.goto('/workbench/')
    await page.getByRole('link', { name: '个人问答' }).click()
    await page.getByLabel(/支付回调.md/).check()
    await page.getByLabel('你的问题').fill(data.question)
    await page.getByRole('button', { name: '发送问题' }).click()
    const current = page.getByRole('region', { name: '当前会话' })
    await expect(current).toContainText('本轮范围')
    await expect(current).not.toContainText('最多重试 3 次')
    await page.getByRole('button', { name: '停止回答' }).click()
    await expect(current).toContainText('已停止')
    await page.evaluate(() => window.deliverAfterStop())
    await api.delete(hold, { data })
    await expect(current.getByText('最多重试 3 次')).toHaveCount(1)
    await current.getByRole('button', { name: /支付回调.md · V1/ }).click()
    await expect(page.locator('mark')).toHaveText('最多重试 3 次')
    await page.keyboard.press('Escape')
    await expect(current).toContainText('已停止')
    await expect(current).not.toContainText('迟到结果')
    const [entry] = await (await api.get('/api/conversations')).json()
    const turns = await (await api.get('/api/conversations/' + entry.id)).json()
    expect(turns).toMatchObject([{ status: 'STOPPED' }])
    expect(turns[0].events.map(e => e.sequence)).toEqual([0, 1])
    expect(sends).toBe(1)
    expect(await (await api.post(counter, { data })).json()).toEqual({ calls: 1 })
  } finally {
    await api.delete(hold, { data })
    await api.delete(counter, { data })
  }
})
