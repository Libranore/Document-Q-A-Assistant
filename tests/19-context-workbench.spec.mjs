import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'

async function post(api, path, data) {
  const response = await api.post(path, { data })
  expect(response.status(), await response.text()).toBe(200)
  return response.json()
}

const register = api => post(api, '/api/accounts', { account: 'chat-' + randomUUID(), password: 'synthetic-only' })

const button = (page, name) => page.getByRole('button', { name, exact: true })
const create = async (api, name) => '/api/projects/' + (await post(api, '/api/projects', { name })).id
const file = n => ({ filename: '重试规则.md', text: '正式环境支付失败后最多重试 ' + n + ' 次。' })
const question = '正式环境支付失败后最多重试几次？'
const visit = async (page, name) => {
  await button(page, '切换工作空间').click()
  await button(page.getByRole('dialog'), name).click()
}

test('按项目和版本查证，同名文档不能串入，追问保持范围，日期和越权版本先核对', async ({ request }) => {
  await register(request)
  const a = await create(request, '项目甲')
  const b = await create(request, '项目乙')
  const doc = await post(request, a + '/documents', file(3))
  await post(request, a + '/documents/' + doc.id + '/versions', file(9))
  await post(request, b + '/documents', file(7))
  const scope = { repositoryId: 0, pages: [{ document: doc.id, version: 1 }] }
  for (const text of ['CI/CD 结果如何？', 'I/O 失败怎么处理？', '本仓库的 CI/CD 失败怎么处理？', 'TCP/IP 协议有何要求？', 'CI/CD.']) {
    const result = await post(request, a + '/questions', { question: text, scope })
    expect(result.question).toBe(text)
    expect(result.answer).not.toContain('9 次')
  }
  for (const text of ['team/frontend 的结果', '改查 CI/CD', '切换到 TCP/IP']) {
    expect((await request.post(a + '/questions', { data: { question: text, scope } })).status()).toBe(400)
  }
  const first = await post(request, a + '/questions', { question, scope })
  expect(first.answer).toContain('3 次')
  expect(first.answer).not.toContain('9 次')
  const next = await post(request, a + '/questions', { question: '几次？', conversationId: first.id })
  expect(next.answer).toContain('3 次')
  for (const [root, asOf] of [[b, ''], [a, '2001-01-01']]) {
    expect((await request.post(root + '/questions', { data: { scope, question, asOf } })).status()).toBe(404)
  }
})

test('项目助手恢复本人会话，固定、取消固定、返回与跨标签撤权', async ({ page, request }, info) => {
  test.setTimeout(65000)
  const api = page.request
  const { account } = await register(api)
  await register(request)
  const a = await create(request, '项目甲')
  const b = await create(api, '项目乙')
  await post(request, a + '/members', { account })
  await post(api, a + '/accept', {})
  const member = (await (await api.get('/api/projects')).json()).find(p => a.endsWith(p.id))
  const doc = await post(api, a + '/documents', file(3))
  await post(api, a + '/documents/' + doc.id + '/versions', file(9))
  await post(api, b + '/documents', file(7))
  await post(api, b + '/questions', { question: '乙组' + question, scope: { repositoryId: 0 } })
  await page.goto('/workbench/p/' + member.id + '?view=library')
  await button(page, '版本记录').click()
  await button(page, '查看 V1 原文').click()
  await button(page, '打开助手').click()
  const panel = page.getByRole('region', { name: '项目助手' })
  const editor = panel.getByLabel('向助手提问')
  await expect(panel).toContainText('当前对象 · 重试规则.md · V1')
  await editor.fill(question)
  await button(panel, '发送问题').click()
  await expect(panel).toContainText('3 次', { timeout: 15000 })
  await editor.fill('甲的私有草稿')
  await button(panel, '收起助手').click()
  await page.keyboard.press('Escape')
  await button(page, '查看 V2 原文').click()
  await button(page, '打开助手').click()
  for (const name of ['加入当前页面', '对比', '新开会话']) await expect(button(panel, name)).toBeVisible()
  await expect(editor).toHaveValue('甲的私有草稿')
  await expect(panel).toContainText('3 次')
  await panel.getByLabel('查询日期').fill('2099-01-01')
  await editor.fill('V2 有什么变化？')
  await button(panel, '发送问题').click()
  await expect(panel.getByRole('alert')).toContainText('版本')
  await panel.getByLabel('查询日期').fill('')
  await button(panel, '对比').click()
  await expect(panel).toContainText('对比 · 重试规则.md · V2')
  await button(panel, '移除页面').click()
  await editor.fill('甲的私有草稿')
  await button(panel, '收起助手').click()
  await page.keyboard.press('Escape')
  await button(page, '打开助手').click()
  await visit(page, '项目乙')
  await expect(panel).toContainText('乙组')
  await expect(editor).toHaveValue('')
  await page.goBack()
  await expect(editor).toHaveValue('甲的私有草稿')
  await button(panel, '固定会话').click()
  await visit(page, '项目乙')
  await expect(panel).toContainText('浏览空间 · 项目乙')
  await expect(panel).toContainText('私人会话 · 项目甲')
  await expect(panel).not.toContainText('乙组')
  await page.screenshot({ path: info.outputPath('pinned.png') })
  await button(panel, '取消固定').click()
  await expect(panel).toContainText('乙组')
  await visit(page, '项目甲')
  await button(panel, '固定会话').click()
  await visit(page, '项目乙')
  await expect(editor).toHaveValue('甲的私有草稿')
  await page.reload()
  await expect(panel).toContainText('私人会话 · 项目甲')
  await expect(panel).toContainText('3 次')
  await expect(editor).toHaveValue('')
  await editor.fill('撤权后必须清理')
  const removed = await request.delete(a + '/members/' + account, {
    headers: { 'X-Membership-Revision': member.membershipRevision, 'X-Expected-Accepted': 'true' },
  })
  expect(removed.ok()).toBeTruthy()
  await expect(panel).toContainText('乙组', { timeout: 12000 })
  await expect(editor).toHaveValue('')
  await expect(page.locator('body')).not.toContainText('项目甲')
  expect(await page.evaluate(() => JSON.stringify([sessionStorage, localStorage]))).not.toMatch(/私有草稿|乙组|项目甲/)
})

test('仓库单独失权时清除助手标题、引用和草稿，再次授权也不还原原草稿', async ({ page }) => {
  test.setTimeout(60000)
  const api = page.request
  await register(api)
  const root = await create(api, '仓库复验')
  await post(api, '/api/gitlab/token', { token: 'pat-964' })
  await post(api, root + '/repositories', { repositoryIds: [31] })
  await post(api, root + '/questions', { question: 'team/frontend !12 生产环境失败后最多重试几次？', scope: { repositoryId: 31 } })
  await page.goto('/workbench/p/' + root.split('/').at(-1))
  await button(page, '打开助手').click()
  const panel = page.getByRole('region', { name: '项目助手' })
  const editor = panel.getByLabel('向助手提问')
  await expect(panel).toContainText('5 次', { timeout: 12000 })
  await editor.fill('受限内容')
  const revoke = 'http://127.0.0.1:18173/source-state?user=964&repo=31&mode=revoke'
  await api.post(revoke)
  try {
    await expect(panel).not.toContainText('5 次', { timeout: 13000 })
    await expect(panel).not.toContainText('team/frontend')
    await expect(editor).toHaveValue('')
  } finally { await api.delete(revoke) }
  await post(api, root + '/sync', {})
  await page.getByRole('link', { name: '项目资料', exact: true }).click()
  await expect(editor).toHaveValue('')
})

test('恢复顺序取提问时间，限定小业务不移除上轮版本，冲突版本拒答', async ({ request }) => {
  await register(request)
  const a = await create(request, '排序与范围')
  const doc = await post(request, a + '/documents', file(3))
  await post(request, a + '/documents/' + doc.id + '/versions', file(9))
  const pages = [{ document: doc.id, version: 1 }]
  const first = await post(request, a + '/questions', { question, scope: { repositoryId: 0, pages } })
  const next = await post(request, a + '/questions', { question, conversationId: first.id, scope: { business: '支付' } })
  const dated = await post(request, a + '/questions', { question, asOf: '2008-01-01', scope: { repositoryId: 0 } })
  expect((await (await request.get(a + '/conversations?history=true')).json())[0].id).toBe(dated.id)
  expect(next.pages).toEqual(pages)
  const conflict = await request.post(a + '/questions', {
    data: { question: 'V2 有什么变化？', conversationId: first.id, asOf: '2099-01-01' },
  })
  expect(conflict.status()).toBe(400)
})

test('项目助手排队后切换页面，复验原会话并只发送一次下一问', async ({ page }) => {
  test.setTimeout(45000)
  const api = page.request
  await register(api)
  const root = await create(api, '排队项目')
  await post(api, root + '/repository', { repository: 'team/collab' })
  const key = randomUUID().slice(0, 8)
  await post(api, root + '/connection', { token: 'full-' + key })
  const hold = 'http://127.0.0.1:18082/hold-history'
  const first = '财务核对暗号写了什么？' + key
  const next = '重试几次？'
  await api.put(hold, { data: { question: first } })
  let id
  try {
    id = (await post(api, root + '/questions?background=true', { question: first })).id
    await page.goto('/workbench/p/' + root.split('/').at(-1))
    await button(page, '打开助手').click()
    await page.getByLabel('向助手提问').fill(next)
    await button(page, '排队发送').click()
    await page.getByRole('link', { name: '项目资料', exact: true }).click()
    await expect(page.getByRole('main')).toContainText('项目资料')
    await expect(button(page, '取消排队')).toBeVisible()
  } finally { await api.delete(hold, { data: { question: first } }) }
  const list = async () => (await (await api.get(root + '/conversations?history=true')).json())
  await expect.poll(async () => (await list()).map(e => e.question), { timeout: 18000 }).toEqual([next, first])
  const [entry] = await list()
  const answer = await api.get(root + '/conversations/' + entry.id)
  expect((await answer.json()).previousId).toBe(id)
})

test('追问只增加小业务仍保留历史截止日期和分支，允许显式更正', async ({ request }) => {
  await register(request)
  const root = await create(request, '按原条件')
  const history = await post(request, root + '/questions', {
    question, asOf: '2024-01-10', scope: { branch: 'release' },
  })
  const follow = await post(request, root + '/questions', {
    question: '为什么定为 3 次？', conversationId: history.id, scope: { business: '支付' },
  })
  expect(follow.scope).toContain('release')
  expect(follow.scope).toContain('2024-01-10')
  expect(follow.scope).toContain('支付')
  const changed = await post(request, root + '/questions', {
    question, conversationId: follow.id, asOf: '2024-01-20', scope: { branch: 'main' },
  })
  expect(changed.scope).toContain('main')
  expect(changed.scope).toContain('2024-01-20')
  expect(changed.scope).not.toContain('release')
})

test('分页按提问时刻排序，历史截止日期不能把当前会话推到末页', async ({ page: browser }, info) => {
  const request = browser.request
  test.setTimeout(90000)
  await register(request)
  const root = await create(request, '跨页记录')
  const ids = []
  for (let i = 0; i < 21; i++) {
    const row = await post(request, root + '/questions', { question: i ? question : '首条问题' + question, asOf: i === 20 ? '2024-01-10' : '2024-01-20' })
    ids.unshift(row.id)
  }
  const path = root + '/conversations?history=true'
  const page = await request.get(path)
  expect((await page.json()).map(e => e.id)).toEqual(ids.slice(0, 20))
  expect(page.headers()['x-history-next']).toBe('20')
  expect((await (await request.get(path + '&offset=20')).json()).map(e => e.id)).toEqual(ids.slice(20))
  expect((await request.get(root + '/conversations/' + ids[20])).status()).toBe(200)
  for (const invalid of ['-1', '20&offset=40', '']) {
    expect((await request.get(path + '&offset=' + invalid)).status()).toBe(400)
  }
  await browser.goto('/workbench/p/' + root.split('/').at(-1) + '?view=history')
  const history = browser.getByRole('region', { name: '项目问答历史' })
  await button(history, '较早会话').click()
  const oldest = button(history, '首条问题' + question)
  await expect(oldest).toBeVisible()
  await browser.screenshot({ path: info.outputPath('older.png') })
  await button(history, '较新会话').click()
  await expect(button(history, '较早会话')).toBeVisible()
  await expect(oldest).toHaveCount(0)
  await history.getByLabel('搜索会话标题').fill('首条问题')
  await expect(oldest).toBeVisible()
  await oldest.click()
  await browser.screenshot({ path: info.outputPath('search.png') })
})

test('先提问的部署核对较晚结束，不挤掉后来提问的文档会话', async ({ request: api }) => {
  test.setTimeout(60000)
  await register(api)
  const root = await create(api, '异步排序')
  const repo = 'delivery/order-' + randomUUID()
  const token = 'full-' + repo
  await post(api, root + '/repository', { repository: repo })
  await post(api, root + '/connection', { token })
  await post(api, root + '/tasks', { issue: 17, mr: 8, environment: 'production' })
  const barrier = 'http://127.0.0.1:18173/hold-task-tool?token=' + token
  await api.put(barrier)
  const pending = api.post(root + '/questions', { data: { question: '上线了吗？' } })
  let later
  try {
    await expect.poll(async () => (await (await api.get(barrier)).json()).reading).toBeTruthy()
    later = await post(api, root + '/questions?background=true', { question, scope: { repositoryId: 0 } })
  } finally {
    await api.delete(barrier)
  }
  const earlier = await (await pending).json()
  expect(earlier.deliverySources.length).toBeGreaterThan(0)
  const entries = await (await api.get(root + '/conversations?history=true')).json()
  expect(entries.map(item => item.id)).toEqual([later.id, earlier.id])
})
