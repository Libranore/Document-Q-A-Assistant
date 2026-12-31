import { test, expect } from '@playwright/test'
import { localQueue } from './brief-rocketmq.mjs'
import { startApp, stop } from './runtime-app.mjs'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'

const inbox = '/api/workbench/notifications'
async function json(response) {
  expect(response.status(), await response.text()).toBe(200)
  return response.json()
}
const post = (api, path, data = {}) => api.post(path, { data }).then(json)
const get = (api, path = inbox) => api.get(path).then(json)
const register = api => post(api, '/api/accounts', { account: 'notices-' + randomUUID(), password: 'test-password' })

async function setup(api, initial = 'failed') {
  await register(api)
  const { id } = await post(api, '/api/projects', { name: '核对发布' })
  const root = '/api/projects/' + id
  const repo = 'delivery/inbox-' + randomUUID().replaceAll('-', '')
  await post(api, root + '/repository', { repository: repo })
  await post(api, root + '/connection', { token: 'full-' + repo })
  const stage = async stage => {
    expect((await api.post('http://127.0.0.1:18173/delivery-stage', { params: { repo, stage } })).ok()).toBeTruthy()
  }
  await stage(initial)
  const task = await post(api, root + '/tasks', { issue: 17, mr: 8, environment: 'production' })
  return { task, stage, root, id, url: root + '/tasks/' + task.id }
}

test('交付风险按事件去重，已呈现范围全部已读不吞新修订，也不授予正式阅读', async ({ request: api }) => {
  const { task, url, stage } = await setup(api)
  const first = await get(api)
  expect(first).toMatchObject({ unread: 1, items: [{ task: task.id, level: 'urgent', title: '交付测试失败', read: false }] })
  await get(api, url)
  expect((await get(api)).items[0].ids).toEqual(first.items[0].ids)
  await stage('conflict')
  await get(api, url)
  await post(api, inbox + '/read', { ids: first.items[0].ids })
  const merged = await get(api)
  expect(merged).toMatchObject({ unread: 1, items: [{ title: '交付证据冲突', read: false }] })
  expect(merged.items).toHaveLength(1)
  expect(merged.items[0].ids).toHaveLength(2)
  for (let i = 0; i < 2; i++) await post(api, inbox + '/read', { ids: merged.items[0].ids })
  expect((await get(api)).unread).toBe(0)
  expect(await get(api, url)).toMatchObject({ read: false, completed: false, canComplete: false })
  expect((await get(api, '/api/workbench/todos')).items.some(row => row.priority === 'P0' && !row.closed)).toBe(true)
})

test('补证与转交只提醒当前接收人，成员离开后清除旧入口并提醒创建者', async ({ page, request: api }) => {
  const { task, url, root, id } = await setup(api)
  const other = page.request
  const { account } = await register(other)
  await post(api, root + '/members', { account })
  await post(other, root + '/accept')
  const owner = await get(api)
  expect((await get(other)).unread).toBe(0)
  expect((await other.post(inbox + '/read', { data: { ids: owner.items[0].ids } })).status()).toBe(404)
  expect((await get(api)).unread).toBe(1)
  await post(api, '/api/workbench/todos/' + id + '/' + task.id, { version: 0, term: 0, assignee: account })
  const assigned = await get(other)
  expect(assigned).toMatchObject({ unread: 1, items: [{ level: 'important', title: '你有新的补证任务', task: task.id }] })
  expect(JSON.stringify(assigned)).not.toContain('交付测试失败')
  await post(api, url + '/transfer', { account })
  expect((await get(other)).unread).toBe(2)
  expect((await get(api)).unread).toBe(0)
  expect((await api.delete(root + '/members/' + account)).ok()).toBeTruthy()
  expect(await get(other)).toMatchObject({ unread: 0, items: [] })
  expect((await other.post(inbox + '/read', { data: { ids: assigned.items[0].ids } })).status()).toBe(404)
  expect(await get(api)).toMatchObject({ unread: 1, items: [{ title: '成员已离开，交付职责待重新分配' }] })
})

test('提醒已读后调整期限仍提醒到期阻塞，未到期的阻塞不打紧急标记', async ({ request: api }) => {
  const { task, id } = await setup(api, 'initial')
  const first = await get(api)
  expect(first.items[0]).toMatchObject({ level: 'important', title: '交付待补齐依据' })
  await post(api, inbox + '/read', { ids: first.items[0].ids })
  await post(api, '/api/workbench/todos/' + id + '/' + task.id, { version: 0, term: 0, due: '2020-01-01' })
  expect(await get(api)).toMatchObject({ unread: 1, items: [{ level: 'urgent', title: '交付已到期，阻塞尚未解除' }] })
})

test('通知队列离线不阻塞交付，恢复后重投不重复提醒也不重置已读', async ({ playwright }, info) => {
  test.skip(!process.env.BRIEF_ROCKETMQ_HOME, '需要本地 RocketMQ')
  test.setTimeout(125000)
  const { namesrv, broker } = localQueue(22463)
  const api = await playwright.request.newContext({ baseURL: 'http://127.0.0.1:22457' })
  const app = startApp(22457, 18174, {
    BRIEF_NAMESRV: namesrv, BRIEF_TOPIC: 'BriefTest', BRIEF_GROUP: 'BriefTestConsumer',
    DELIVERY_GITLAB_URL: 'http://127.0.0.1:18173', DELIVERY_SYNC_PERIOD_MS: '120000',
    JAVA_TOOL_OPTIONS: '"-Duser.home=' + info.outputDir + '"',
    LOGGING_FILE_NAME: info.outputPath('app.log'),
  })
  let queue
  try {
    await expect.poll(async () => (await api.get('/projects.html').catch(() => null))?.status(),
      { timeout: 35000 }).toBe(200)
    const { task } = await setup(api)
    expect((await get(api)).unread).toBe(0)
    queue = broker(info)
    const log = () => readFileSync(info.outputPath('broker.log'), 'utf8')
    await expect.poll(log, { timeout: 25000 }).toContain('RocketMQ ready')
    await expect.poll(async () => (await get(api)).unread, { timeout: 45000 }).toBe(1)
    const { items } = await get(api)
    expect(items[0].task).toBe(task.id)
    await post(api, inbox + '/read', { ids: items[0].ids })
    queue.stdin.write('D')
    await expect.poll(log, { timeout: 20000 }).toContain('Duplicate acknowledged')
    expect(await get(api)).toMatchObject({ unread: 0, items: [{ read: true, ids: items[0].ids }] })
    const packet = JSON.parse(readFileSync(info.outputPath('envelope.json'), 'utf8'))
    expect(Object.keys(packet).sort()).toEqual(['contract', 'eventId', 'occurredAt', 'traceId', 'type'])
  } finally {
    if (queue) await stop(queue)
    await stop(app)
    await api.dispose()
  }
})

test('工作台收到紧急提醒，打开消息回到原任务摘要，全部已读不处理业务', async ({ page }) => {
  const api = page.request
  const { task, url } = await setup(api)
  await page.goto('/workbench/')
  const bell = page.getByRole('button', { name: '消息中心', exact: true })
  await expect(bell).toContainText('1')
  await expect(page.getByRole('region', { name: '需要关注' })).toContainText('交付测试失败')
  await bell.click()
  const dialog = page.getByRole('dialog', { name: '消息中心' })
  await dialog.getByRole('button', { name: '未读', exact: true }).click()
  await dialog.getByRole('button', { name: '全部已读' }).click()
  await expect(dialog).toContainText('暂无未读消息')
  await dialog.getByRole('button', { name: '全部', exact: true }).click()
  await dialog.getByRole('button', { name: /交付测试失败/ }).click()
  const detail = page.getByRole('dialog', { name: '任务摘要' })
  await expect(detail).toContainText(task.id.slice(0, 8))
  await expect(detail).toContainText('仅预览，不记录正式阅读')
  await page.keyboard.press('Escape')
  await expect(bell).toBeFocused()
  expect(await get(api, url)).toMatchObject({ read: false, completed: false })
})
