import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'

const endpoint = '/api/workbench/search'
async function post(api, url, data = {}) {
  const response = await api.post(url, { data })
  expect(response.status(), url).toBe(200)
  return response.json()
}
const login = api => post(api, '/api/accounts', { account: 'find-' + randomUUID(), password: 'synthetic-only' })
const find = (api, query, after) => post(api, endpoint, { query, after })
const open = (api, key) => api.post(endpoint + '/open', { data: { key } })
const create = async (api, name) => '/api/projects/' + (await post(api, '/api/projects', { name })).id

test('按当前账号和版本检索，稳定分页，撤权后不再命中且原定位失效', async ({ request: owner, page }) => {
  const api = page.request
  await login(owner)
  const user = await login(api)
  const project = await create(owner, '售后')
  await post(owner, project + '/members', { account: user.account })
  await post(api, project + '/accept')
  for (let i = 0; i < 14; i++)
    await post(owner, project + '/documents', { filename: '发票' + i + '.md', text: '售后凭证 第' + i + '项' })
  const other = await create(owner, '售后')
  await post(owner, other + '/documents', { filename: '内部.md', text: '售后凭证 不允许' })
  const response = await api.post(endpoint, { data: { query: '售后凭证' } })
  expect(response.status()).toBe(200)
  expect(response.headers()['cache-control']).toContain('no-store')
  const first = await response.json()
  expect(first.next).toBeTruthy()
  expect(await find(api, '售后凭证')).toEqual(first)
  const second = await find(api, '售后凭证', first.next)
  const items = [...first.items, ...second.items]
  expect(new Set(items.map(item => item.key)).size).toBe(14)
  expect(items).toHaveLength(14)
  expect(JSON.stringify(items)).not.toMatch(/内部|不允许/)
  const key = items[0].key
  expect((await (await open(api, key)).json()).text).toContain('售后凭证')
  expect((await open(owner, key)).status()).toBe(404)
  expect((await owner.delete(project + '/members/' + user.account)).ok()).toBe(true)
  expect((await open(api, key)).status()).toBe(404)
  expect((await find(api, '售后凭证')).items).toEqual([])
  expect((await api.get(endpoint + '?query=x')).ok()).toBe(false)
  expect((await api.post(endpoint, { data: { query: 'x'.repeat(201) } })).status()).toBe(400)
})

test('只返回本人的问答，手册按指定版本打开，项目文档撤回后原会话标题也被移除', async ({ page, request }) => {
  const api = page.request
  const me = await login(api)
  await login(request)
  const project = await create(request, '结算')
  await post(request, project + '/members', { account: me.account })
  await post(api, project + '/accept')
  const source = await post(request, project + '/documents', { filename: '结算.md', text: '支付失败后最多重试 3 次。' })
  const chat = await post(api, project + '/questions/selected', {
    question: '独有问题支付失败重试几次？', scope: { mode: 'strict', references: [{ document: source.id, version: 1 }] },
  })
  const result = await find(api, '独有问题')
  expect(result.items).toHaveLength(1)
  expect(result.items[0]).toMatchObject({ group: '本人会话', id: chat.id })
  expect((await find(request, '独有问题')).items).toHaveLength(0)
  expect((await request.delete(project + '/documents/' + source.id, { headers: { 'X-Confirm-Version': '1' } })).status()).toBe(204)
  expect((await find(api, '独有问题')).items).toHaveLength(0)
  const upload = await api.post('/api/manuals', { multipart: { file: {
    name: '个人索引.md', mimeType: 'text/markdown', buffer: Buffer.from('个人凭证归档。'),
  } } })
  expect(upload.status()).toBe(201)
  await expect.poll(async () => (await find(api, '个人凭证')).items.length).toBe(1)
  const manual = (await find(api, '个人凭证')).items[0]
  expect(manual).toMatchObject({ version: 'V1', space: '个人空间' })
  expect((await (await open(api, manual.key)).json()).text).toContain('个人凭证归档')
  expect((await find(request, '个人凭证')).items).toHaveLength(0)
})

test('Ctrl+K 搜索与返回恢复条件，关键词不进地址或持久存储，撤回清除原文', async ({ page }, info) => {
  const api = page.request
  await login(api)
  const root = await create(api, '订单空间')
  const doc = await post(api, root + '/documents', { filename: '凭证.md', text: '凭证暗号 ZOOM774。' })
  await page.goto('/workbench/')
  const urls = []
  page.on('request', r => urls.push(r.url()))
  await page.getByRole('button', { name: '全局搜索' }).waitFor()
  await page.keyboard.press('Control+k')
  const dialog = page.getByRole('dialog', { name: '全局搜索' })
  const input = dialog.getByRole('searchbox')
  await expect(input).toBeFocused()
  await expect(dialog).toContainText('快捷操作')
  await input.fill('ZOOM774')
  const item = dialog.getByRole('button', { name: /凭证.md/ })
  await item.click()
  await expect(dialog.getByRole('article')).toContainText('凭证暗号')
  await dialog.getByRole('button', { name: '返回搜索结果' }).click()
  await expect(item).toBeFocused()
  await expect(input).toHaveValue('ZOOM774')
  await dialog.screenshot({ path: info.outputPath('search.png') })
  await item.click()
  expect((await api.delete(root + '/documents/' + doc.id, { headers: { 'X-Confirm-Version': '1' } })).status()).toBe(204)
  await expect(dialog).not.toContainText('凭证暗号', { timeout: 6500 })
  expect(decodeURIComponent(urls.join(' '))).not.toContain('ZOOM774')
  expect(await page.evaluate(() => JSON.stringify([location.href, localStorage, sessionStorage, history.state]))).not.toContain('ZOOM774')
  await input.fill('订单空间')
  await dialog.getByRole('button', { name: /订单空间/ }).first().click()
  await expect(page).toHaveURL(new RegExp(root.split('/').at(-1)))
  await expect(page.getByRole('heading', { name: '项目概览', exact: true })).toBeVisible()
  await page.goBack()
  await expect(input).toHaveValue('订单空间')
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
})


test('GitLab 同号对象按仓库区分，撤销旧绑定后定位和标题均不可用', async ({ request }) => {
  await login(request)
  const root = await create(request, '双仓')
  await post(request, '/api/gitlab/token', { token: 'pat-4101' })
  await post(request, root + '/repositories', { repositoryIds: [21, 31] })
  await post(request, root + '/sync')
  const issues = (await find(request, '#12')).items
  expect(issues.map(r => r.id).sort()).toEqual(['21#12', '31#12'])
  const merges = (await find(request, '!12')).items
  expect(merges.map(r => r.id).sort()).toEqual(['21!12', '31!12'])
  for (const row of merges) expect(row.version).toMatch(/^[a-f0-9]{40}$/)
  expect((await (await open(request, issues[0].key)).json()).url).toContain('/-/issues/12')
  expect((await request.delete(root + '/repositories/21')).ok()).toBe(true)
  expect((await open(request, merges.find(m => m.id === '21!12').key)).status()).toBe(404)
  expect((await find(request, '!12')).items.map(r => r.id)).toEqual(['31!12'])
})
