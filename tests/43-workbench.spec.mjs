import { test, expect } from '@playwright/test'
import { localQueue } from './brief-rocketmq.mjs'
import { startApp, stop } from './runtime-app.mjs'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'

async function post(api, path, data = {}) {
  const result = await api.post(path, { data })
  expect(result.status(), await result.text()).toBe(200)
  return result.json()
}
async function setup(api, user) {
  await post(api, '/api/accounts', { account: 'todos-' + randomUUID(), password: 'test-member' })
  const { id } = await post(api, '/api/projects', { name: '支付发布' })
  const root = '/api/projects/' + id
  await post(api, '/api/gitlab/token', { token: 'pat-' + user })
  const link = await post(api, root + '/repositories', { repositoryIds: [31, 21] })
  await post(api, root + '/sync')
  return { id, root, link }
}
async function todos(api, query = '') {
  const result = await api.get('/api/workbench/todos' + query)
  expect(result.status(), await result.text()).toBe(200)
  return result.json()
}

test('只按本人 GitLab ID 汇总指派，同号 Issue 跨仓独立，作者和同名者无职责', async ({ page, request }) => {
  await setup(page.request, 4301)
  const { id, root } = await setup(request, 4302)
  const { items } = await todos(page.request)
  expect(items.map(i => i.gitlab.repository).sort()).toEqual(['team/frontend', 'team/pay'])
  expect(items).toContainEqual(expect.objectContaining({ role: 'issue', closed: false, cycle: 1,
    gitlab: expect.objectContaining({ iid: 12, title: '核对发布 31' }) }))
  expect((await todos(request)).count).toBe(0)
  const inbox = '/api/workbench/notifications'
  const notices = async api => (await api.get(inbox)).json()
  expect((await notices(page.request)).items.map(n => n.gitlab.repository).sort()).toEqual(['team/frontend', 'team/pay'])
  expect((await notices(request)).unread).toBe(0)

  // Follow another user's issue without acquiring their duties. A later assignment supersedes the optional alert.
  const follows = '/api/workbench/follows'
  const options = async () => (await request.get(follows)).json()
  const target = (await options()).find(o => o.kind === 'issue' && o.title.includes('team/pay #12'))
  expect(target).toBeTruthy()
  await post(request, follows, { project: id, kind: 'issue', id: target.id, following: true })
  await change(request, '4302/21', { title: '需求变更', updated_at: '2026-04-02T00:00:00Z' })
  await post(request, root + '/sync')
  await post(request, root + '/sync')
  const watch = await notices(request)
  expect(watch).toMatchObject({ unread: 1, items: [{ level: 'watch', gitlab: { repository: 'team/pay', iid: 12 } }] })
  expect(watch.items[0].ids).toHaveLength(1)
  await post(request, inbox + '/read', { ids: watch.items[0].ids })
  await change(request, '4302/21', { assignees: [{ id: 4302 }], updated_at: '2026-04-03T00:00:00Z' })
  await post(request, root + '/sync')
  expect((await notices(request)).items.filter(n => !n.read).map(n => n.level)).toEqual(['important'])
  await request.post(fixture + '/source-state?user=4302&repo=21&mode=revoke')
  await post(request, root + '/sync')
  expect((await notices(request)).items).toEqual([])
  expect((await options()).some(o => o.id === target.id)).toBe(false)
  expect((await notices(page.request)).unread).toBe(2)
})

const fixture = 'http://127.0.0.1:18173'
const change = (api, key, data) => api.post(fixture + '/todo-state', { params: { key }, data })

test('重复同步、迟到关闭不覆盖新周期，缺字段时隐藏责任而不误判已完成', async ({ page }) => {
  const api = page.request
  const { root } = await setup(api, 4303)
  async function sync(day, changes) {
    await change(api, '4303/31', { updated_at: '2026-04-0' + day + 'T02:00:00Z', ...changes })
    await post(api, root + '/sync')
    return todos(api)
  }
  const frontend = result => result.items.filter(i => i.gitlab.repository === 'team/frontend')
    .map(i => [i.cycle, i.closed])
  expect(frontend(await sync(2, { state: 'closed' }))).toEqual([[1, true]])
  expect(frontend(await sync(3, {}))).toEqual([[2, false], [1, true]])
  expect(frontend(await sync(3, {}))).toEqual([[2, false], [1, true]])
  expect(frontend(await sync(2, { state: 'closed' }))).toEqual([[2, false], [1, true]])
  const unclear = await sync(4, { assignees: null })
  expect(unclear.coverage).toBe('partial')
  expect(unclear.items.filter(i => !i.closed).map(i => i.gitlab.repository)).toEqual(['team/pay'])
  expect(frontend(await sync(5, {}))).toEqual([[2, false], [1, true]])
  expect(frontend(await sync(6, { assignees: [] }))).toEqual([[1, true], [2, true]])
})

test('待审阅与作者待处理动作以本人未结请求为准，返回 GitLab 只读入口', async ({ page }) => {
  const api = page.request
  const { root } = await setup(api, 4304)
  const url = '?source=mr'
  expect((await todos(api, url)).items.map(i => [i.role, i.gitlab.repository, i.priority]))
    .toEqual([['review', 'team/frontend', 'P1'], ['follow', 'team/pay', 'P2']])
  await change(api, '4304/31', { done: true })
  await post(api, root + '/sync')
  expect((await todos(api, url + '&filter=completed')).items.map(i => i.role)).toEqual(['review'])
  await page.goto('/workbench/')
  const panel = page.getByRole('region', { name: '我的待办' })
  await panel.getByLabel('待办来源').selectOption('mr')
  const item = panel.getByRole('button', { name: /支付变更 21/ })
  await item.click()
  await expect(panel.getByRole('link', { name: '前往 GitLab 处理' }))
    .toHaveAttribute('href', fixture + '/team/pay/-/merge_requests/12')
  await expect(panel.getByText('核对本项交付')).toHaveCount(0)
  await expect(panel.getByRole('article').getByRole('button', { name: /完成|解除/ })).toHaveCount(0)
})

test('GitLab 事件在队列恢复后只发布有效来源，重复消费保留唯一周期', async ({ playwright }, info) => {
  test.skip(!process.env.BRIEF_ROCKETMQ_HOME, '需要本地 RocketMQ')
  test.setTimeout(120000)
  const { namesrv, broker } = localQueue(21443)
  const api = await playwright.request.newContext({ baseURL: 'http://127.0.0.1:21437' })
  const app = startApp(21437, 18174, {
    BRIEF_NAMESRV: namesrv, BRIEF_TOPIC: 'BriefTest', BRIEF_GROUP: 'BriefTestConsumer',
    DELIVERY_SYNC_PERIOD_MS: '120000', JAVA_TOOL_OPTIONS: '"-Duser.home=' + info.outputDir + '"',
    LOGGING_FILE_NAME: info.outputPath('app.log'),
  })
  let queue
  try {
    await expect.poll(async () => (await api.get('/projects.html').catch(() => null))?.status(),
      { timeout: 35000 }).toBe(200)
    const { root } = await setup(api, 4301)
    expect(await todos(api)).toMatchObject({ coverage: 'partial', items: [] })
    expect((await api.delete(root + '/repositories/31')).ok()).toBe(true)
    queue = broker(info)
    const ready = () => readFileSync(info.outputPath('broker.log'), 'utf8')
    await expect.poll(ready, { timeout: 22000 }).toContain('RocketMQ ready')
    await expect.poll(async () => (await todos(api)).items.map(i => i.gitlab.repository),
      { timeout: 45000 }).toEqual(['team/pay'])
    queue.stdin.write('D')
    await expect.poll(ready, { timeout: 20000 }).toContain('Duplicate acknowledged')
    expect((await todos(api)).items.map(i => i.cycle)).toEqual([1])
  } finally {
    if (queue) await stop(queue)
    await stop(app)
    await api.dispose()
  }
})

test('本地不能解除源职责，部分失权、过期、换绑后按当前授权过滤计数和历史', async ({ page }) => {
  const api = page.request
  const { root, id } = await setup(api, 4305)
  const inbox = '/api/workbench/notifications'
  const before = await (await api.get(inbox)).json()
  expect(before.unread).toBe(2)
  const [item] = (await todos(api)).items
  expect((await api.patch('/api/workbench/personal-todos/' + item.task,
    { data: { version: 1, closed: true } })).status()).toBe(404)
  expect((await api.post('/api/workbench/todos/' + id + '/' + item.task,
    { data: { term: 1, version: 0 } })).status()).toBe(404)
  expect((await todos(api)).count).toBe(2)
  await change(api, '4305/31', { state: 'closed', updated_at: '2026-04-04T00:00:00Z' })
  await post(api, root + '/sync')
  expect((await todos(api, '?filter=completed')).count).toBe(1)
  const revoked = fixture + '/source-state?user=4305&repo=31&mode=revoke'
  await api.post(revoked)
  await post(api, root + '/sync')
  expect((await todos(api)).items.map(i => i.gitlab.repository)).toEqual(['team/pay'])
  expect((await todos(api, '?filter=completed')).count).toBe(0)
  expect((await (await api.get(inbox)).json()).items.map(i => i.gitlab.repository)).toEqual(['team/pay'])
  await api.post(fixture + '/deny?token=pat-4305')
  await post(api, root + '/sync')
  expect((await todos(api)).count).toBe(0)
  expect(await (await api.get(inbox)).json()).toMatchObject({ items: [], unread: 0 })
  expect((await api.post(inbox + '/read', { data: { ids: before.items[0].ids } })).status()).toBe(404)
  expect((await api.delete('/api/gitlab')).ok()).toBe(true)
  await post(api, '/api/gitlab/token', { token: 'pat-4306' })
  await post(api, root + '/sync')
  expect((await todos(api)).count).toBe(0)
})

test('Issue 事件补读仅对应仓库和编号，重复或迟到的载荷不能结束新职责', async ({ playwright }) => {
  test.setTimeout(70000)
  const api = await playwright.request.newContext({ baseURL: 'http://127.0.0.1:21438' })
  const app = startApp(21438, 18174, {
    DELIVERY_SYNC_PERIOD_MS: '120000', DELIVERY_INCREMENTAL_PERIOD_MS: '250', BRIEF_NAMESRV: '',
  })
  try {
    await expect.poll(async () => (await api.get('/projects.html').catch(() => null))?.status(),
      { timeout: 35000 }).toBe(200)
    const { root, link } = await setup(api, 4307)
    const notify = () => api.post(root + '/gitlab-events', {
      headers: { 'X-Gitlab-Token': link.hookSecrets[31] },
      data: { project: { id: 31, path_with_namespace: 'team/frontend' }, object_kind: 'issue',
        object_attributes: { iid: 12, project_id: 31, action: 'close', state: 'closed' } },
    })
    for (const id of [21, 31]) await change(api, '4307/' + id, {
      state: 'closed', updated_at: '2026-04-03T00:00:00Z',
    })
    expect((await notify()).ok()).toBeTruthy()
    await expect.poll(async () => (await todos(api, '?filter=completed')).items.map(i => i.gitlab.repository))
      .toEqual(['team/frontend'])
    await change(api, '4307/31', { updated_at: '2026-04-04T00:00:00Z' })
    await notify()
    await notify()
    await expect.poll(async () => (await todos(api)).items.filter(i => !i.closed).map(i => i.cycle).sort())
      .toEqual([1, 2])
  } finally {
    await stop(app)
    await api.dispose()
  }
})
