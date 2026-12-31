import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'

const follows = '/api/workbench/follows'
const inbox = '/api/workbench/notifications'
async function json(response) {
  expect(response.status(), await response.text()).toBe(200)
  return response.json()
}
const post = (api, url, data = {}) => api.post(url, { data }).then(json)
const get = (api, url = inbox) => api.get(url).then(json)
const register = api => post(api, '/api/accounts', { account: 'watch-' + randomUUID(), password: 'synthetic-only' })

async function setup(owner, reader) {
  await register(owner)
  const { id: project } = await post(owner, '/api/projects', { name: '收款核对' })
  const root = '/api/projects/' + project
  const { account } = await register(reader)
  await post(owner, root + '/members', { account })
  await post(reader, root + '/accept')
  const doc = await post(owner, root + '/documents', { filename: '交接说明.md', text: '首版' })
  const publish = text => post(owner, root + '/documents/' + doc.id + '/versions', { filename: '交接说明.md', text })
  const follow = (api, kind, id, following = true) => post(api, follows, { project, kind, id, following })
  return { project, root, doc, publish, follow, account }
}

test('项目和文档关注只发一次，取消、撤权和重新加入不泄露历史', async ({ request: owner, page }) => {
  const reader = page.request
  const { root, project, doc, publish, follow, account } = await setup(owner, reader)
  await follow(reader, 'project', project)
  await follow(reader, 'document', doc.id)
  await follow(reader, 'document', doc.id)
  expect((await get(owner, follows)).filter(row => row.following)).toEqual([])
  await publish('第二版')
  const update = await get(reader)
  expect(update).toMatchObject({ unread: 1, items: [{ level: 'watch', target: { kind: 'document', id: doc.id, version: 2 } }] })
  expect(update.items[0].ids).toHaveLength(1)
  expect((await get(owner)).unread).toBe(0)
  await follow(reader, 'document', doc.id, false)
  expect((await get(reader)).unread).toBe(1)
  await follow(reader, 'project', project, false)
  await publish('第三版')
  expect((await get(reader)).items).toEqual([])
  await follow(reader, 'document', doc.id)
  expect((await get(reader)).unread).toBe(0)
  await publish('第四版')
  const { items } = await get(reader)
  expect(items[0].target.version).toBe(4)
  expect((await owner.delete(root + '/members/' + account)).ok()).toBeTruthy()
  expect(await get(reader, follows)).toEqual([])
  expect((await get(reader)).items).toEqual([])
  expect((await reader.post(inbox + '/read', { data: { ids: items[0].ids } })).status()).toBe(404)
  expect((await reader.post(follows, { data: { project, kind: 'document', id: doc.id, following: true } })).status()).toBe(404)
  await post(owner, root + '/members', { account })
  await post(reader, root + '/accept')
  expect((await get(reader, follows)).some(row => row.following)).toBe(false)
  expect((await get(reader)).unread).toBe(0)
})

test('关注交付不重复派发职责，稍后提醒只影响本人并保留并发新风险', async ({ request: owner, page }) => {
  const reader = page.request
  const { root, project, follow } = await setup(owner, reader)
  const repo = 'delivery/follow-' + randomUUID().replaceAll('-', '')
  await post(owner, root + '/repository', { repository: repo })
  await post(owner, root + '/connection', { token: 'full-' + repo })
  const change = stage => owner.post('http://127.0.0.1:18173/delivery-stage', { params: { repo, stage } })
  await change('failed')
  const task = await post(owner, root + '/tasks', { issue: 17, mr: 8, environment: 'production' })
  const url = root + '/tasks/' + task.id
  await follow(owner, 'task', task.id)
  await follow(reader, 'task', task.id)
  const ids = (await get(owner)).items[0].ids
  const later = inbox + '/snooze'
  expect((await reader.post(later, { data: { ids } })).status()).toBe(404)
  await post(owner, later, { ids })
  expect(await get(owner)).toMatchObject({ unread: 0, snoozed: 1, items: [] })
  expect((await get(owner, '/api/workbench/todos')).items.some(t => t.priority === 'P0' && !t.closed)).toBe(true)
  // A stale tab marking its previous page read must not silence a scheduled reminder.
  expect(await post(owner, inbox + '/read', { ids })).toEqual({ changed: 0 })
  await change('conflict')
  await get(owner, url)
  expect(await get(owner)).toMatchObject({ unread: 1, snoozed: 1, items: [{ level: 'urgent' }] })
  expect(await get(reader)).toMatchObject({ unread: 1, items: [{ level: 'watch', target: { kind: 'task', id: task.id } }] })
  expect(JSON.stringify(await get(reader))).not.toContain('交付证据冲突')
  const delayed = await get(owner, inbox + '?snoozedOnly=true')
  expect(delayed.items[0].ids).toEqual(ids)
  await post(owner, inbox + '/restore', { ids })
  const restored = await get(owner)
  expect(restored.items).toHaveLength(1)
  expect(restored.items[0].ids).toHaveLength(2)
  await follow(owner, 'task', task.id, false)
  await follow(reader, 'task', task.id, false)
  await change('new')
  await get(owner, url)
  expect((await get(owner)).items[0].ids).toHaveLength(3)
  expect((await get(reader)).items).toEqual([])
  expect(await get(owner, url)).toMatchObject({ read: false, completed: false })
})

test('在消息中心管理关注、恢复稍后提醒后打开对应原文，撤回后清理入口', async ({ page, request: owner }) => {
  const reader = page.request
  const { root, doc, publish } = await setup(owner, reader)
  await page.goto('/workbench/')
  await page.getByRole('button', { name: '消息中心', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '消息中心' })
  await dialog.getByRole('button', { name: '管理关注' }).click()
  await dialog.getByRole('button', { name: '关注 交接说明.md', exact: true }).click()
  await expect(dialog.getByRole('button', { name: '取消关注 交接说明.md' })).toBeVisible()
  await dialog.getByRole('button', { name: '全部', exact: true }).click()
  await publish('仅本次发布的值班约定')
  const entry = dialog.getByRole('button', { name: /交接说明.md · V2/ })
  await expect(entry).toBeVisible({ timeout: 9000 })
  await dialog.getByRole('button', { name: '稍后提醒', exact: true }).click()
  await expect(entry).not.toBeVisible()
  await dialog.getByRole('button', { name: /已暂缓/ }).click()
  await dialog.getByRole('button', { name: '恢复提醒' }).click()
  await dialog.getByRole('button', { name: '全部', exact: true }).click()
  await entry.click()
  await expect(page.getByRole('dialog', { name: '文档原文' })).toContainText('仅本次发布的值班约定')
  expect((await get(reader, '/api/workbench/activity?section=changes')).items.some(i => i.title.includes('交接说明.md'))).toBe(true)
  expect((await owner.delete(root + '/documents/' + doc.id, { headers: { 'X-Confirm-Version': '2' } })).ok()).toBeTruthy()
  await expect(page.getByRole('dialog')).not.toContainText('仅本次发布的值班约定', { timeout: 9000 })
  expect((await get(reader)).items).toEqual([])
  expect((await get(reader, follows)).some(o => o.id === doc.id)).toBe(false)
})
