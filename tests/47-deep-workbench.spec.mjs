import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { startApp, stop } from './runtime-app.mjs'

const center = '/api/workbench/jobs'
const post = async (api, path, data = {}) => {
  const res = await api.post(path, { data })
  expect(res.status(), await res.text()).toBe(200)
  return res.json()
}
const read = async (api, path) => {
  const res = await api.get(path)
  expect(res.status(), await res.text()).toBe(200)
  return res.json()
}

async function setup(api) {
  const credentials = { account: 'deep-' + randomUUID(), password: 'isolated-only' }
  await post(api, '/api/accounts', credentials)
  const { id } = await post(api, '/api/projects', { name: '深度核对' })
  const root = '/api/projects/' + id
  const doc = await post(api, root + '/documents', { filename: '值班.md', text: '值班安排在周六。' })
  return { root, id, doc, credentials }
}

const question = '值班安排写了什么？'
const body = { question, scope: { repositoryId: 0 }, depth: 'deep' }

test('深度确认点与结果可跨服务重启，任务中心和原会话不会自动执行或重复领取', async ({ playwright }, info) => {
  test.setTimeout(110000)
  const api = await playwright.request.newContext({ baseURL: 'http://127.0.0.1:21474' })
  // Keep the five-call quota across restarts without sharing it with concurrent test JARs.
  const config = { DELIVERY_REDIS_URL: 'redis://127.0.0.1:18174/14',
    DELIVERY_JDBC_URL: 'jdbc:h2:file:' + info.outputPath('deep').replaceAll('\\', '/') +
    ';MODE=PostgreSQL;WRITE_DELAY=0' }
  let app = startApp(21474, 18174, config)
  const ready = () => expect.poll(async () => (await api.get('/projects.html').catch(() => null))?.status(),
    { timeout: 30000 }).toBe(200)
  const restart = async credentials => {
    await stop(app)
    app = startApp(21474, 18174, config)
    await ready()
    await post(api, '/api/account-session', credentials)
  }
  try {
    await ready()
    const { root, credentials } = await setup(api)
    const draft = await post(api, root + '/questions/prepare', body)
    const path = root + '/conversations/' + draft.id
    expect(draft.run).toMatchObject({ status: 'confirmation', calls: 0, completed: [] })
    await restart(credentials)
    expect(await read(api, center)).toMatchObject([{ id: draft.id, state: 'confirmation', confirmationRequired: true }])
    for (const confirmed of [false, 'true', null])
      expect((await api.post(path + '/resume', { data: { confirmed } })).status()).toBe(428)
    expect((await read(api, path)).run).toEqual(draft.run)
    const confirm = () => post(api, path + '/resume', { confirmed: true })
    await Promise.all([confirm(), confirm()])
    await expect.poll(async () => (await read(api, path)).run.status).toBe('complete')
    const result = await read(api, path)
    expect(result.answer).toContain('周六')
    expect(result.citations).toMatchObject([{ sha: 'v1' }])
    await restart(credentials)
    expect(await read(api, path)).toEqual(result)
    expect(await read(api, center)).toMatchObject([{ id: draft.id, state: 'success' }])
    expect(await read(api, root + '/conversations?history=true')).toHaveLength(1)
  } finally {
    await stop(app)
    await api.dispose()
  }
})

test('等待期间发生版本变化时拒绝沿用原确认，其他账号不能越权确认', async ({ request: api, page }) => {
  const { root, doc } = await setup(api)
  const draft = await post(api, root + '/questions/prepare', body)
  const path = root + '/conversations/' + draft.id
  await setup(page.request)
  const confirm = api => api.post(path + '/resume', { data: { confirmed: true } })
  expect((await confirm(page.request)).status()).toBe(404)
  await post(api, root + '/documents/' + doc.id + '/versions', { filename: '值班.md', text: '值班安排在周三。' })
  expect((await confirm(api)).status()).toBe(409)
  expect((await read(api, path)).run).toMatchObject({ status: 'invalid', calls: 0, completed: [] })
  expect(await read(api, center)).toMatchObject([{ state: 'failed', canResume: false, canRetry: false }])
  expect((await confirm(api)).status()).toBe(409)
})

test('确认前离页返回任务中心，原问题等待本人明确选择，执行后仍是同一轮', async ({ page }, info) => {
  const api = page.request
  const { id } = await setup(api)
  await page.goto('/workbench/p/' + id + '?view=history')
  await page.getByLabel('你的问题').fill(question)
  await page.getByLabel('调查深度').selectOption('deep')
  await page.getByRole('button', { name: '发送问题' }).click()
  const dialog = page.getByRole('dialog', { name: '确认深度调查' })
  await expect(dialog).toContainText('预算')
  const [before] = await read(api, center)
  expect(before).toMatchObject({ title: question, state: 'confirmation' })
  await page.goto('/workbench/?view=library')
  await page.getByRole('button', { name: '任务中心', exact: true }).click()
  const job = page.getByRole('article').filter({ hasText: question })
  await expect(job).toContainText('等待用户确认')
  await job.getByRole('button', { name: '回到会话确认' }).click()
  await expect(page).toHaveURL(new RegExp('turn=' + before.id))
  const article = page.getByRole('article', { name: '当前会话' }).first()
  await expect(article).toContainText('尚未开始执行')
  await article.getByRole('button', { name: '核对并继续' }).click()
  await expect(dialog).toContainText(question)
  await dialog.screenshot({ path: info.outputPath('deep-confirm.png') })
  await dialog.getByRole('button', { name: '确认调查' }).click()
  await expect(article).toContainText('周六', { timeout: 12000 })
  expect(await read(api, center)).toMatchObject([{ id: before.id, state: 'success' }])
})

test('确认前外部批准和提交已经变化，即使同步未到也阻止发布', async ({ request: api }) => {
  const { root } = await setup(api)
  await post(api, '/api/gitlab/token', { token: 'pat-25008' })
  await post(api, root + '/repositories', { repositoryIds: [21] })
  await post(api, root + '/sync')
  const scope = { repositoryId: 21, issue: 12, mr: 12 }
  const deep = { scope, depth: 'deep', question: '核对生产交付条件' }
  for (const repo of ['pending', '21']) {
    const draft = await post(api, root + '/questions/prepare', deep)
    const path = root + '/conversations/' + draft.id
    await api.post('http://127.0.0.1:18173/source-state?user=25008&repo=' + repo + '&mode=update')
    expect((await api.post(path + '/resume', { data: { confirmed: true } })).status()).toBe(409)
    expect(await read(api, path)).toMatchObject({ run: { status: 'invalid', calls: 0 }, deliverySources: [] })
    await post(api, root + '/sync')
  }
})

test('深度查证执行中重启后停在原阶段，过期决定不能重复计费，换绑后拒绝恢复', async ({ playwright }, info) => {
  test.setTimeout(100000)
  const api = await playwright.request.newContext({ baseURL: 'http://127.0.0.1:21474' })
  const config = { DELIVERY_REDIS_URL: 'redis://127.0.0.1:18174/15',
    DELIVERY_JDBC_URL: 'jdbc:h2:file:' + info.outputPath('lost').replaceAll('\\', '/') +
    ';MODE=PostgreSQL;WRITE_DELAY=0', DELIVERY_INQUIRY_LEASE_MS: '1800' }
  const ready = () => expect.poll(async () => (await api.get('/projects.html').catch(() => null))?.status(),
    { timeout: 30000 }).toBe(200)
  const hold = 'http://127.0.0.1:18082/hold-history'
  const question = '财务核对暗号写了什么？' + randomUUID().slice(0, 8)
  let app = startApp(21474, 18174, config)
  try {
    await ready()
    const { root, credentials } = await setup(api)
    const bind = () => post(api, root + '/connection', { token: 'full-' + randomUUID().slice(0, 8) })
    await post(api, root + '/repository', { repository: 'team/collab' })
    await bind()
    await api.put(hold, { data: { question } })
    const draft = await post(api, root + '/questions/prepare', { question, depth: 'deep' })
    const path = root + '/conversations/' + draft.id
    const confirm = { confirmed: true }
    await post(api, path + '/resume', confirm)
    await expect.poll(async () => (await read(api, path)).run, { timeout: 15000 })
      .toMatchObject({ status: 'running', calls: 1, completed: ['已检索可读原文'] })
    await stop(app)
    await api.delete(hold, { data: { question } })
    app = startApp(21474, 18174, config)
    await ready()
    await post(api, '/api/account-session', credentials)
    const paused = await read(api, path)
    expect(paused.run).toMatchObject({ status: 'paused', calls: 1, completed: ['已检索可读原文'] })
    expect(paused.answer).toContain('银杏')
    const interrupted = (await read(api, center)).find(job => job.id === draft.id)
    expect(interrupted.reason).toContain('可能已计费')
    expect(interrupted).toMatchObject({ canResume: true, confirmationRequired: true })
    expect(paused.run.checkpoint).toMatch(/^[a-f0-9]{64}$/)
    expect((await api.post(path + '/resume', { data: confirm })).status()).toBe(428)
    expect((await read(api, path)).run).toEqual(paused.run)
    await api.delete(root + '/connection')
    await bind()
    expect((await api.post(path + '/resume', { data: { confirmed: true, checkpoint: paused.run.checkpoint } })).status()).toBe(409)
    const invalid = await read(api, path)
    expect(invalid.run).toMatchObject({ status: 'invalid', calls: 1 })
    expect(invalid.answer).not.toContain('银杏')
  } finally {
    await api.delete(hold, { data: { question } })
    await stop(app)
    await api.dispose()
  }
})
