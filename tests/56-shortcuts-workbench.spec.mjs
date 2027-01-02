import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'

const personal = '/api/workbench/personal-todos'
const projects = '/api/projects'
const root = id => projects + '/' + id
async function json(response) {
  expect(response.status(), await response.text()).toBe(200)
  return response.json()
}
const post = (api, url, data = {}) => api.post(url, { data }).then(json)
const get = (api, url) => api.get(url).then(json)
const register = api => post(api, '/api/accounts', { account: 'quick-' + randomUUID(), password: 'test-only' })
const project = (api, name) => post(api, projects, { name }).then(p => p.id)
const button = (where, name) => where.getByRole('button', { name, exact: true })
async function open(page, name) {
  await button(page, '全局搜索').click()
  const panel = page.getByRole('dialog', { name: '全局搜索' })
  await button(panel, name).click()
  return panel
}
const target = panel => panel.getByLabel('目标空间')

test('重新加入后旧快捷请求不得写入新成员周期', async ({ page, request: owner }) => {
  await register(owner)
  const api = page.request
  const { account, generation } = await register(api)
  const id = await project(owner, '成员变更')
  async function join() {
    await post(owner, root(id) + '/members', { account })
    return post(api, root(id) + '/accept')
  }
  const original = await join()
  const headers = { 'X-Membership-Revision': original.membershipRevision, 'X-Session-Generation': generation }
  expect((await owner.delete(root(id) + '/members/' + account)).ok()).toBeTruthy()
  const todo = { title: '禁止回退', project: id }
  expect((await api.post(personal, { headers, data: todo })).status()).toBe(404)
  expect((await join()).membershipRevision).not.toBe(original.membershipRevision)
  expect((await api.post(personal, { headers, data: todo })).status()).toBe(409)
  const docs = root(id) + '/documents'
  expect((await api.post(docs, { headers, data: { filename: '旧版.md', text: '拒绝' } })).status()).toBe(409)
  expect(await get(owner, docs)).toEqual([])
  expect((await get(api, '/api/workbench/todos')).count).toBe(0)
})

test('快捷待办按浏览空间默认，切换目标后重复提交仅创建一条，失败保留输入', async ({ page }) => {
  const api = page.request
  await register(api)
  const a = await project(api, '源项目')
  const b = await project(api, '目标项目')
  await page.goto('/workbench/p/' + a)
  const panel = await open(page, '新建待办')
  await expect(target(panel)).toHaveValue(a)
  const title = panel.getByLabel('待办标题')
  await title.fill('核实目标')
  await target(panel).selectOption(b)
  let attempts = 0
  await page.route('**' + personal, route => ++attempts === 1 ? route.fulfill({ status: 409 }) : route.continue())
  await button(panel, '创建待办').click()
  await expect(panel.getByRole('alert')).toBeVisible()
  await expect(title).toHaveValue('核实目标')
  await button(panel, '创建待办').evaluate(b => { b.click(); b.click() })
  await expect(panel).toContainText('已创建待办')
  expect(attempts).toBe(2)
  expect((await get(api, '/api/workbench/todos')).items).toMatchObject([{ project: b, personal: { title: '核实目标' } }])
  await page.keyboard.press('Escape')
  await expect(button(page, '全局搜索')).toBeFocused()
})

test('换项目清除上传文件和目录，窄屏确认只写目标项目', async ({ page }, info) => {
  const api = page.request
  await register(api)
  const a = await project(api, '项目甲')
  const b = await project(api, '项目乙')
  await post(api, root(a) + '/folders', { name: '仅甲' })
  await page.setViewportSize({ width: 390, height: 780 })
  await page.goto('/workbench/p/' + a)
  const panel = await open(page, '上传资料')
  await panel.getByLabel('上传目录').selectOption('仅甲')
  const file = panel.getByLabel('Markdown 文件')
  const data = { name: '说明.md', mimeType: 'text/markdown', buffer: Buffer.from('请核对空间') }
  await file.setInputFiles(data)
  await target(panel).selectOption(b)
  await expect(file).toHaveValue('')
  await expect(panel.getByLabel('上传目录')).toHaveValue('')
  await expect(panel).not.toContainText('仅甲')
  await file.setInputFiles(data)
  await expect(panel).toContainText('项目成员可见')
  await panel.screenshot({ path: info.outputPath('quick-upload.png') })
  await button(panel, '确认上传').click()
  await expect(panel).toContainText('已上传')
  expect(await get(api, root(a) + '/documents')).toEqual([])
  expect(await get(api, root(b) + '/documents')).toMatchObject([{ filename: '说明.md', version: 1 }])
  expect(await get(api, '/api/manuals')).toEqual([])
})

test('新建交付只保存所选项目草稿，换仓清空原编号，拒绝过时来源', async ({ page }) => {
  const api = page.request
  await register(api)
  const a = await project(api, '甲仓')
  const b = await project(api, '乙仓')
  await post(api, '/api/gitlab/token', { token: 'pat-56001' })
  await post(api, root(a) + '/repositories', { repositoryIds: [21] })
  await post(api, root(b) + '/repositories', { repositoryIds: [31] })
  await page.goto('/workbench/')
  const panel = await open(page, '新建交付任务')
  await expect(target(panel)).toHaveValue('')
  await target(panel).selectOption(a)
  await panel.getByLabel('需求编号').fill('12')
  await panel.getByLabel('MR 编号').fill('12')
  await button(panel, '添加 MR').click()
  await target(panel).selectOption(b)
  await expect(panel.getByLabel('需求编号')).toHaveValue('')
  await expect(panel.getByLabel('需求仓库')).toHaveValue('31')
  await expect(panel.getByLabel('MR 清单')).toBeEmpty()
  await panel.getByLabel('需求编号').fill('12')
  await button(panel, '保存草稿').click()
  await expect(panel).toContainText('已保存交付草稿')
  const tasks = root(b) + '/tasks'
  expect(await get(api, root(a) + '/tasks')).toEqual([])
  const headers = { 'X-Draft-Sources-Revision': 'obsolete' }
  const data = { issueRepositoryId: 31, issue: 12, environment: '', configuration: '', mergeRequests: [] }
  expect((await api.post(tasks + '/drafts', { data, headers })).status()).toBe(409)
  expect(await get(api, tasks)).toMatchObject([{ status: 'DRAFT' }])
})

test('Ctrl+K 不抢编辑焦点，快捷提问不继承固定会话或自动外发', async ({ page }) => {
  const api = page.request
  await register(api)
  const a = await project(api, '固定会话空间')
  const b = await project(api, '正在浏览')
  await page.goto('/workbench/p/' + a)
  await button(page, '打开助手').click()
  const question = page.getByLabel('向助手提问')
  await question.fill('原草稿')
  await page.keyboard.press('Control+k')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(question).toBeFocused()
  await button(page, '固定会话').click()
  await button(page, '切换工作空间').click()
  await button(page.getByRole('dialog'), '正在浏览').click()
  await expect(page.getByRole('region', { name: '项目助手' })).toContainText('私人会话 · 固定会话空间')
  await button(page, '收起助手').click()
  const prior = button(page, '退出登录')
  await prior.focus()
  await page.keyboard.press('Control+k')
  const panel = page.getByRole('dialog', { name: '全局搜索' })
  await button(panel, '快捷提问').click()
  await expect(target(panel)).toHaveValue(b)
  await page.keyboard.press('Escape')
  await expect(prior).toBeFocused()
  const sent = []
  page.on('request', req => { if (req.method() === 'POST' && req.url().endsWith('/questions')) sent.push(req.url()) })
  await open(page, '快捷提问')
  await panel.getByLabel('问题内容').fill('核对本次变更')
  await target(panel).selectOption(a)
  await button(panel, '交给助手').click()
  await expect(question).toHaveValue('核对本次变更')
  await expect(page.getByRole('region', { name: '项目助手' })).toContainText('私人会话 · 固定会话空间')
  expect(sent).toEqual([])
  await button(page, '切回原草稿').click()
  await expect(question).toHaveValue('原草稿')
})

test('上传前验权与实际写入之间撤权，两个项目和个人手册都不落文件', async ({ page, request: owner }) => {
  const api = page.request
  await register(owner)
  const { account } = await register(api)
  const a = await project(api, '原空间')
  const b = await project(owner, '待撤权空间')
  await post(owner, root(b) + '/members', { account })
  const joined = await post(api, root(b) + '/accept')
  await page.goto('/workbench/p/' + a)
  const panel = await open(page, '上传资料')
  await target(panel).selectOption(b)
  await panel.getByLabel('Markdown 文件').setInputFiles({
    name: '不得发布.md', mimeType: 'text/markdown', buffer: Buffer.from('只授权指定项目'),
  })
  const destination = root(b) + '/documents'
  const writes = []
  await page.route('**/api/projects/*/documents', async route => {
    const req = route.request()
    if (req.method() !== 'POST') return route.continue()
    writes.push(new URL(req.url()).pathname)
    expect(req.headers()['x-membership-revision']).toBe(joined.membershipRevision)
    expect((await owner.delete(root(b) + '/members/' + account)).ok()).toBeTruthy()
    const response = await route.fetch()
    expect(response.status()).toBe(404)
    await route.fulfill({ response })
  })
  const rejected = page.waitForResponse(r => r.url().endsWith(destination) && r.request().method() === 'POST')
  await button(panel, '确认上传').click()
  expect((await rejected).status()).toBe(404)
  expect(writes).toEqual([destination])
  expect(await get(owner, destination)).toEqual([])
  expect(await get(api, root(a) + '/documents')).toEqual([])
  expect(await get(api, '/api/manuals')).toEqual([])
})

test('从项目切回个人上传并提问，确认后只向本人所选的手册版本发送一次', async ({ page }) => {
  const api = page.request
  await register(api)
  const id = await project(api, '原项目')
  await page.goto('/workbench/p/' + id)
  const panel = await open(page, '上传资料')
  await target(panel).selectOption('')
  await panel.getByLabel('Markdown 文件').setInputFiles({
    name: '快捷支付.md', mimeType: 'text/markdown', buffer: Buffer.from('支付回调最多重试 3 次。'),
  })
  await button(panel, '确认上传').click()
  await expect(panel).toContainText('已上传资料')
  await button(panel, '完成').click()
  await expect.poll(async () => (await get(api, '/api/manuals'))[0]?.latestAvailableVersion?.number).toBe(1)
  const [manual] = await get(api, '/api/manuals')
  expect(await get(api, root(id) + '/documents')).toEqual([])
  const sent = []
  page.on('request', r => { if (r.method() === 'POST' && r.url().includes('/questions')) sent.push(r) })
  await open(page, '快捷提问')
  await target(panel).selectOption('')
  await panel.getByLabel('问题内容').fill('支付回调最多重试几次？')
  await button(panel, '交给助手').click()
  const assistant = page.getByRole('region', { name: '个人手册助手' })
  await expect(assistant.getByLabel('向助手提问')).toHaveValue('支付回调最多重试几次？')
  await assistant.getByRole('checkbox', { name: /快捷支付/ }).check()
  expect(sent).toHaveLength(0)
  await button(assistant, '发送问题').click()
  await expect(button(assistant, '按当前条件重新生成')).toBeVisible({ timeout: 15000 })
  expect(sent).toHaveLength(1)
  expect(sent[0].url()).toMatch(/\/api\/questions$/)
  expect(sent[0].postDataJSON().versions).toEqual({ [manual.id]: 1 })
})
