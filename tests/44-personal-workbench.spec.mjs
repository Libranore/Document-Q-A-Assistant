import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'

const personal = '/api/workbench/personal-todos'
const list = '/api/workbench/todos'
async function read(res) {
  expect(res.status(), await res.text()).toBe(200)
  return res.json()
}
const post = (api, path, data = {}) => api.post(path, { data }).then(read)
const register = api => post(api, '/api/accounts', { account: 'todo-' + randomUUID(), password: 'test-plan' })
const items = (api, params = {}) => api.get(list, { params }).then(read).then(page => page.items)

test('未绑定 GitLab 也能创建和筛选本人计划，今天按上海日界，无期限不算逾期', async ({ page, request }) => {
  const api = page.request
  const { account } = await register(api)
  await register(request)
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date())
  const { id } = await post(api, personal, { title: '   整理清单  ', note: '准备复盘' })
  await post(api, personal, { title: '确认排期', due: today })
  await post(api, personal, { title: '补齐材料', due: '2020-01-01' })
  await post(api, personal, { title: '归档', due: '2099-12-31' })
  expect(await items(api, { filter: 'today' })).toMatchObject([{ priority: 'P1', due: today }])
  expect(await items(api, { filter: 'overdue' })).toMatchObject([{ priority: 'P1', due: '2020-01-01' }])
  expect(await items(api, { source: 'personal', priority: 'P2' })).toMatchObject([{ due: '2099-12-31' }])
  expect(await items(api, { project: 'personal', priority: 'P3' })).toMatchObject([{
    account, task: id, role: 'personal', overdue: false, closed: false,
    personal: { title: '整理清单', note: '准备复盘', version: 1 },
  }])
  expect(await items(api, { source: 'confirm' })).toEqual([])
  expect(await items(request)).toEqual([])
  for (const data of [{ title: '\u00a0' }, { title: '日期错误', due: '2027-02-29' }])
    expect((await api.post(personal, { data })).status()).toBe(400)
})

const patch = (api, id, data) => api.patch(personal + '/' + id, { data })

test('同版本并发修改只能成功一次，重复完成不另起版本，其他账号不能读写关联待办', async ({ page, request }) => {
  const api = page.request
  const me = await register(api)
  await register(request)
  const project = (await post(request, '/api/projects', { name: '预算核算' })).id
  const root = '/api/projects/' + project
  const draft = { title: '草稿', project, due: '2020-03-01' }
  await post(request, root + '/members', { account: me.account })
  expect((await api.post(personal, { data: draft })).status()).toBe(404)
  await post(api, root + '/accept')
  const { id, version } = await post(api, personal, draft)
  expect(await items(api, { project })).toMatchObject([{ task: id, project }])
  expect(await items(request, { project })).toEqual([])
  expect((await patch(request, id, { version, closed: true })).status()).toBe(404)
  const writes = await Promise.all(['改期', '取消'].map(title => patch(api, id, { version, title })))
  expect(writes.map(r => r.status()).sort()).toEqual([200, 409])
  const title = writes[0].ok() ? '改期' : '取消'
  expect(await items(api)).toMatchObject([{ project, due: draft.due, personal: { title, version: 2 } }])
  expect((await patch(api, id, { closed: true })).status()).toBe(400)
  expect((await patch(api, id, { version, closed: true })).status()).toBe(409)
  expect((await request.delete(root + '/members/' + me.account)).ok()).toBe(true)
  const hidden = await items(api)
  expect(JSON.stringify(hidden)).not.toContain(project)
  expect(hidden).toMatchObject([{ personal: { title, version: 2 } }])
  expect((await patch(api, id, { version: 2, project })).status()).toBe(404)
  const finish = () => patch(api, id, { version: 2, closed: true }).then(read)
  expect(await Promise.all([finish(), finish()])).toEqual([{ id, version: 3 }, { id, version: 3 }])
  expect(await items(api, { filter: 'overdue' })).toEqual([])
  expect(await items(api, { filter: 'completed' })).toMatchObject([{ closed: true, personal: { title, version: 3 } }])
})

test('双标签编辑保留冲突输入，核对新版后再保存，完成后只在自己的清单中标记', async ({ page, context }) => {
  test.setTimeout(60000)
  const api = page.request
  await register(api)
  const { id } = await post(api, '/api/projects', { name: '周报项目' })
  const button = (tab, name) => tab.getByRole('button', { name, exact: true })
  const title = tab => tab.getByLabel('待办标题')
  await page.goto('/workbench/')
  await button(page, '新建待办').click()
  await title(page).fill('查收周报')
  await page.getByLabel('处理原因').fill('周会前整理')
  await page.getByLabel('关联项目').selectOption(id)
  await button(page, '创建待办').click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  const other = await context.newPage()
  await other.goto(page.url())
  for (const tab of [page, other]) {
    await tab.getByLabel('待办来源').selectOption('personal')
    await expect(tab.getByRole('button', { name: /手动 · 周报项目 · 查收周报/ })).toBeVisible()
    await button(tab, '编辑待办').click()
  }
  await title(other).fill('补充周会纪要')
  await title(page).fill('最新的周报')
  await button(page, '保存修改').click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await button(other, '保存修改').click()
  await expect(other.getByRole('dialog')).toContainText('最新的周报')
  await expect(title(other)).toHaveValue('补充周会纪要')
  expect((await items(api))[0].personal.title).toBe('最新的周报')
  await button(other, '已核对，保留我的输入').click()
  await button(other, '保存修改').click()
  await expect(other.getByRole('article').filter({ hasText: '补充周会纪要' })).toContainText('周会前整理')
  await button(other, '完成待办').click()
  await expect(other.getByRole('article').filter({ hasText: '补充周会纪要' })).toContainText('已手动完成')
  expect(await items(api, { project: id, filter: 'completed' })).toMatchObject([{ personal: { version: 4 } }])
})

test('手动完成不能消除交付阻塞，关联待办不进入项目问答工具', async ({ request: api }) => {
  await register(api)
  const { id: project } = await post(api, '/api/projects', { name: '私人计划隔离' })
  const root = '/api/projects/' + project
  await post(api, root + '/repository', { repository: 'team/pay' })
  await post(api, root + '/connection', { token: 'task-' + randomUUID() })
  const task = await post(api, root + '/tasks', { issue: 51, mr: 1, environment: 'production' })
  const { id, version } = await post(api, personal, { title: '私有备忘', project })
  expect((await patch(api, task.id, { version, closed: true })).status()).toBe(404)
  await patch(api, id, { version, closed: true }).then(read)
  expect(await items(api, { source: 'confirm' })).toMatchObject([{ task: task.id, closed: false }])
  const tools = await post(api, root + '/questions/tools/todos')
  expect(tools.some(item => item.task === task.id)).toBe(true)
  expect(JSON.stringify(tools)).not.toContain('私有备忘')
})
