import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'

const endpoint = '/api/workbench/updates'
async function post(api, path, data) {
  const response = await api.post(path, { data })
  expect(response.status(), await response.text()).toBe(200)
  return response.json()
}
const register = api => post(api, '/api/accounts', { account: 'live-' + randomUUID(), password: 'test-only' })
const create = (api, title) => post(api, '/api/workbench/personal-todos', { title })

test('合并核对仅返回变动，不能用别人的版本获取数据或跨代订阅', async ({ page, request }) => {
  await register(page.request)
  await register(request)
  await create(page.request, '个人计划')
  const input = { todos: {}, notifications: {}, jobs: {}, activity: { window: 'today' } }
  const first = await post(page.request, endpoint, input)
  expect(Object.keys(first).sort()).toEqual(Object.keys(input).sort())
  expect(first.todos.value.items[0].personal.title).toBe('个人计划')
  const known = Object.fromEntries(Object.entries(first).map(([key, item]) => [key, item.revision]))
  expect(await post(page.request, endpoint, { ...input, known })).toEqual({})
  const foreign = await post(request, endpoint, { ...input, known })
  expect(foreign.todos.value.items).toEqual([])
  await create(page.request, '第二项')
  const changed = await post(page.request, endpoint, { ...input, known })
  expect(changed.todos.value.count).toBe(2)
  expect(changed.notifications).toBeUndefined()
  expect((await request.post(endpoint, { data: input, headers: { 'X-Session-Generation': 'old' } })).status()).toBe(409)
})

test('可见时合并增量，编辑期间保留焦点和输入，后台暂停，恢复前台对账', async ({ page }) => {
  await register(page.request)
  const ticks = [], writes = []
  page.on('request', req => {
    if (req.url().endsWith(endpoint)) ticks.push(req.postDataJSON())
    else if (req.method() === 'POST') writes.push(new URL(req.url()).pathname)
  })
  await page.goto('/workbench/')
  await page.getByRole('button', { name: '新建待办' }).click()
  const draft = page.getByLabel('待办标题')
  await draft.fill('未提交的草稿')
  await expect.poll(() => ticks.length).toBeGreaterThan(0)
  expect(ticks[0]).toMatchObject({ notifications: {}, todos: {}, activity: {} })
  writes.length = 0
  const latencies = []
  for (const title of ['加入日程', '检查排期', '核对发版']) {
    await create(page.request, title)
    const start = Date.now()
    await expect(page.getByText(title, { exact: false }).first()).toBeVisible()
    latencies.push(Date.now() - start)
    await expect(draft).toBeFocused()
  }
  console.log('52 commit-to-visible ms', latencies, 'batches', ticks.length)
  expect(ticks.length).toBeLessThanOrEqual(6)
  await expect(page.getByText(/有新动态/).first()).toBeVisible()
  const visibility = state => page.evaluate(value => {
    Object.defineProperty(document, 'visibilityState', { value, configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
  }, state)
  await visibility('hidden')
  const paused = ticks.length
  await create(page.request, '后台新增')
  await page.waitForTimeout(2350)
  expect(ticks.length).toBe(paused)
  await visibility('visible')
  await expect(page.getByText(/后台新增/).first()).toBeVisible({ timeout: 1800 })
  await expect(draft).toHaveValue('未提交的草稿')
  expect(writes).toEqual([])
})

test('阅读中换版保留原文并提示新版本', async ({ page }) => {
  await register(page.request)
  async function upload(id, text) {
    const response = await page.request.post('/api/manuals' + (id ? '/' + id + '/versions' : ''), {
      multipart: { file: { name: '发布手册.md', mimeType: 'text/markdown', buffer: Buffer.from(text) } },
    })
    expect(response.status()).toBe(201)
    return (await response.json()).id
  }
  const id = await upload(null, '旧版原文')
  await page.goto('/workbench/?view=library')
  await page.getByRole('button', { name: '版本记录' }).click()
  await page.getByRole('button', { name: '查看 V1 原文' }).click()
  await upload(id, '新版原文')
  const reader = page.getByRole('dialog')
  await expect(reader).toContainText('已有新版 V2', { timeout: 10000 })
  await expect(reader).toContainText('旧版原文')
  await expect(reader).not.toContainText('新版原文')
})

test('交付变化更新列表和统计，自动对账不发起解读、同步或报告阅读', async ({ page }) => {
  const api = page.request
  await register(api)
  const { id } = await post(api, '/api/projects', { name: '自动核对' })
  const root = '/api/projects/' + id
  await post(api, root + '/repository', { repository: 'team/pay' })
  await post(api, root + '/connection', { token: 'task-' + randomUUID() })
  await page.goto('/workbench/')
  const metric = page.getByRole('button', { name: /当前未结/ })
  await expect(metric).toContainText('0')
  await page.waitForResponse(r => r.url().endsWith(endpoint))
  const writes = []
  page.on('request', r => {
    if (r.method() !== 'GET' && !r.url().endsWith(endpoint)) writes.push(new URL(r.url()).pathname)
  })
  const task = await post(api, root + '/tasks', { issue: 51, mr: 1, environment: 'production' })
  await expect(metric).toContainText('1', { timeout: 8000 })
  await expect(page.getByRole('button', { name: '查看摘要', exact: true })).toBeVisible()
  await page.waitForResponse(r => r.url().endsWith(endpoint))
  const current = await (await api.get(root + '/tasks/' + task.id)).json()
  expect(current).toMatchObject({ read: false, history: task.history })
  expect(writes).toEqual([])
})
