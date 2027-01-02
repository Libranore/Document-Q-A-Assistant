import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'

const preferences = '/api/workbench/preferences'
const detail = '/api/workbench/answer-detail'
const todos = '/api/workbench/todos'
const register = api => post(api, '/api/accounts', { account: 'prefs-' + randomUUID(), password: 'synthetic-only' })
async function post(api, path, data = {}) {
  const response = await api.post(path, { data })
  expect(response.status(), path).toBe(200)
  return response.json()
}
const read = async (api, path) => (await api.get(path)).json()

test('账号设置同步主题并保留既有回答详略，切换账号后恢复各自的偏好', async ({ page }) => {
  const api = page.request
  const { account, generation } = await register(api)
  await post(api, detail, { detail: 'concise' })
  await page.goto('/workbench/')
  await page.getByRole('button', { name: '账号设置' }).click()
  await expect(page.getByLabel('默认回答详略')).toHaveValue('concise')
  const saved = page.waitForResponse(r => r.url().endsWith(preferences) && r.request().method() === 'POST' && r.ok())
  await page.getByRole('button', { name: '深色', exact: true }).click()
  await saved
  await expect(page.locator('html')).toHaveAttribute('data-theme', '深色')
  await api.delete('/api/account-session')
  await register(api)
  await page.reload()
  await expect(page.locator('html')).toHaveAttribute('data-theme', '跟随系统')
  const stale = await api.post(preferences, {
    headers: { 'X-Session-Generation': generation }, data: { kind: 'theme', value: '浅色' },
  })
  expect(stale.status()).toBe(409)
  expect((await read(api, preferences)).theme).toBe('跟随系统')
  expect((await read(api, detail)).detail).toBe('standard')
  await api.delete('/api/account-session')
  await api.post('/api/account-session', { data: { account, password: 'synthetic-only' } })
  await page.reload()
  await expect(page.locator('html')).toHaveAttribute('data-theme', '深色')
  expect((await read(api, detail)).detail).toBe('concise')
})

test('窄屏收藏与折叠只在本人首页保留，失权清理收藏，未启用详略时隐藏设置', async ({ page, request }) => {
  const api = page.request
  const { account } = await register(api)
  await register(request)
  const { id } = await post(request, '/api/projects', { name: 'B 交付' })
  const root = '/api/projects/' + id
  const favorite = { kind: 'favorite', value: id, enabled: true }
  await post(request, root + '/members', { account })
  expect((await api.post(preferences, { data: favorite })).status()).toBe(404)
  await post(api, root + '/accept')
  await post(api, '/api/projects', { name: 'A 计划' })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/workbench/')
  const button = name => page.getByRole('button', { name, exact: true })
  await button('收藏项目 B 交付').click()
  await expect(button('取消收藏项目 B 交付')).toBeVisible()
  await button('折叠继续工作').click()
  await expect(button('继续核对交付')).toBeHidden()
  await page.reload()
  await expect(button('展开继续工作')).toBeVisible()
  await expect(page.getByRole('region', { name: '已加入项目' }).getByRole('button', { name: /^[AB] / }).first()).toHaveText('B 交付')
  expect(await read(request, preferences)).toMatchObject({ favorites: [], folded: [] })
  await button('展开继续工作').click()
  await expect(button('继续核对交付')).toBeVisible()
  expect((await request.delete(root + '/members/' + account)).ok()).toBe(true)
  expect((await read(api, preferences)).favorites).toEqual([])
  expect((await api.post(preferences, { data: favorite })).status()).toBe(404)
  await page.reload()
  await expect(button('A 计划')).toBeVisible()
  await expect(page.getByText('B 交付')).toHaveCount(0)
  await page.route('**/api/workbench/answer-detail', route => route.fulfill({ status: 404 }))
  await button('打开导航').click()
  await button('账号设置').click()
  await expect(button('浅色')).toBeVisible()
  await expect(page.getByText('正在读取回答偏好…')).toHaveCount(0)
  await expect(page.getByText(/默认回答详略|无法读取回答偏好/)).toHaveCount(0)
})

test('置顶跨页只重排本人可见待办，不改变计数、原因、状态与优先级', async ({ page, request }) => {
  const api = page.request
  await register(api)
  await register(request)
  const add = data => post(api, '/api/workbench/personal-todos', data)
  for (let n = 0; n < 30; n++) await add({ title: '原计划 ' + n, due: '2020-03-01' })
  const { id } = await add({ title: '整理记录', due: '2099-03-01' })
  const before = await read(api, todos)
  const cursor = todos + '?cursor=' + before.nextCursor
  const last = await read(api, cursor)
  const item = last.items[0]
  expect(item.task).toBe(id)
  const pin = { key: id + '/personal/1', enabled: true }
  expect((await api.post(todos + '/pin', { data: { key: pin.key } })).status()).toBe(400)
  expect((await request.post(todos + '/pin', { data: pin })).status()).toBe(404)
  await page.goto('/workbench/')
  const list = page.getByRole('region', { name: '我的待办' })
  const button = name => list.getByRole('button', { name, exact: true })
  await button('更多待办').click()
  await button('置顶工作').click()
  await expect(button('取消置顶')).toBeVisible()
  const after = await read(api, todos)
  expect(after.count).toBe(31)
  expect(after.factsRevision).toBe(before.factsRevision)
  expect(after.items).toEqual([item, ...before.items.slice(0, 29)])
  expect((await api.get(cursor)).status()).toBe(409)
  expect((await read(request, todos)).pins).toEqual([])
  await page.reload()
  await expect(button('取消置顶')).toBeVisible()
  await button('取消置顶').click()
  await expect(button('置顶工作')).toBeVisible()
  expect((await read(api, todos)).items).toEqual(before.items)
})
