import { test as base, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'

import { startApp, stop } from './runtime-app.mjs'

// The shared application synchronizes every three seconds. Keep its independent
// GitLab reads out of the strict-mode trace without filtering any tool calls.
const test = base.extend({
  isolated: async ({ browser }, use) => {
    const app = startApp(23425, 18174, { DELIVERY_REDIS_URL: 'redis://127.0.0.1:18174/13',
      DELIVERY_SYNC_PERIOD_MS: '3600000', DELIVERY_INCREMENTAL_PERIOD_MS: '3600000' })
    const context = await browser.newContext({ baseURL: 'http://127.0.0.1:23425' })
    try {
      await expect.poll(async () => (await context.request.get('/projects.html').catch(() => null))?.status(),
        { timeout: 30000 }).toBe(200)
      await use(await context.newPage())
    } finally {
      await context.close()
      await stop(app)
    }
  },
})

const search = '/api/workbench/search'
const gitlab = 'http://127.0.0.1:18173'
async function post(api, url, data = {}) {
  const response = await api.post(url, { data })
  expect(response.status(), url).toBe(200)
  return response.json()
}

async function setup(api, user) {
  await post(api, '/api/accounts', { account: 'handoff-' + randomUUID(), password: 'synthetic-only' })
  const { id } = await post(api, '/api/projects', { name: '支付 A' })
  const root = '/api/projects/' + id
  const upload = n => ({ filename: '支付重试需求.md', text: '正式环境支付失败后最多重试 ' + n + ' 次。' })
  const doc = await post(api, root + '/documents', upload(1))
  for (const n of [2, 3, 99]) await post(api, root + '/documents/' + doc.id + '/versions', upload(n))
  if (user) {
    await post(api, '/api/gitlab/token', { token: 'pat-' + user })
    await post(api, root + '/repositories', { repositoryIds: [21] })
    await post(api, root + '/sync')
  }
  return { id, root, doc }
}

test('交接逐项复验项目、版本与权限，拒绝跨空间和失效的整组选择', async ({ request: api }) => {
  const { id, doc } = await setup(api, 9843)
  const other = (await post(api, '/api/projects', { name: '支付 B' })).id
  await post(api, '/api/projects/' + other + '/documents', { filename: '支付重试.md', text: 'B 限定' })
  const { items } = await post(api, search, { query: '支付重试' })
  const page = items.find(i => i.version === 'V3')
  const mr = items.find(i => i.id === '21!128')
  expect(mr?.version).toMatch(/^[a-f0-9]{40}$/)
  const check = items => api.post(search + '/handoff', { data: { project: id, items } })
  const response = await check([page, mr])
  expect(response.status()).toBe(200)
  expect(await response.json()).toMatchObject({ mode: 'strict', pages: [{ document: doc.id, version: 3 }],
    merges: [{ repositoryId: 21, mr: 128, sha: mr.version }] })
  expect((await check([page, items.find(i => i.project === other)])).ok()).toBe(false)
  expect((await check([{ ...page, version: 'V4' }])).ok()).toBe(false)
  const state = gitlab + '/source-state?user=9843&repo=21&mode='
  for (const mode of ['update', 'revoke']) {
    await api.post(state + mode)
    try {
      expect((await check([page, mr])).ok()).toBe(false)
      expect((await check([page])).ok()).toBe(true)
    } finally { await api.delete(state + mode) }
  }
})

async function searchFor(page, query) {
  await page.getByRole('button', { name: '全局搜索' }).click()
  const dialog = page.getByRole('dialog', { name: '全局搜索' })
  await dialog.getByRole('searchbox').fill(query)
  return dialog
}

test('从支付重试新建严格会话，只查 V3 和 !128，明确改优先后才补查', async ({ isolated: page }, info) => {
  test.setTimeout(90000)
  const api = page.request
  const { id, doc } = await setup(api, 9842)
  await page.goto('/workbench/p/' + id)
  const dialog = await searchFor(page, '支付重试')
  await dialog.getByRole('checkbox', { name: /支付重试需求.md.*V3/ }).check({ timeout: 12000 })
  await dialog.getByRole('checkbox', { name: /!128/ }).check()
  await dialog.getByRole('button', { name: '新建问答' }).click()
  const confirm = dialog.getByRole('region', { name: '确认选材' })
  await expect(confirm).toContainText('支付 A')
  await expect(confirm).toContainText('V3')
  await expect(confirm).toContainText('!128')
  await expect(confirm).toContainText('仅使用所选资料')
  await dialog.screenshot({ path: info.outputPath('confirm.png') })
  await confirm.getByRole('button', { name: '确认交给助手' }).click()
  const panel = page.getByRole('region', { name: '项目助手' })
  await expect(panel).toContainText('已选 2 项 · 仅使用所选资料')
  const reads = async () => (await api.get(gitlab + '/handoff-reads')).json()
  await reads()
  const chat = panel.getByRole('article', { name: '当前会话' })
  async function ask(question, mode) {
    await panel.getByLabel('向助手提问').fill(question)
    const sent = page.waitForRequest('**/questions/selected?background=true')
    await panel.getByRole('button', { name: '发送问题', exact: true }).click()
    const body = (await sent).postDataJSON()
    expect(body.scope).toMatchObject({ mode, references: [
      { repositoryId: 21, mr: 128, sha: 'b'.repeat(40) }, { document: doc.id, version: 3 },
    ] })
    await expect(chat).toContainText(mode === 'strict' ? '仅使用所选资料' : '优先使用所选资料', { timeout: 12000 })
  }
  await ask('已经上线了吗？', 'strict')
  await expect(chat).toContainText('部署状态未知', { timeout: 12000 })
  await ask('正式环境支付失败后最多重试几次？', 'strict')
  await chat.getByRole('button', { name: /支付重试需求.md.*v3/ }).first().click({ timeout: 12000 })
  const original = page.getByRole('dialog', { name: '原文及批准记录' })
  await expect(original).toContainText('3 次')
  await expect(original).not.toContainText('99 次')
  await page.keyboard.press('Escape')
  const paths = await reads()
  expect(paths.some(path => path.endsWith('/merge_requests/128'))).toBe(true)
  for (const path of paths)
    expect(decodeURIComponent(path)).toMatch(/^\/api\/v4\/projects\/(?:21|team\/pay)(?:$|\/repository\/tree\?per_page=1$|\/repository\/files\/Spec.md\?ref=b{40}$|\/merge_requests\/128(?:$|\/notes\/31$))/)
  await panel.getByText('选择参考资料', { exact: true }).click()
  await panel.getByLabel('优先使用所选资料').check()
  await ask('已经上线了吗？', 'prefer')
  await expect(chat).toContainText('部署状态未知', { timeout: 12000 })
})

const button = (screen, name) => screen.getByRole('button', { name, exact: true })
test('加入助手当前会话保留问题和归属，已有严格范围不被替换', async ({ page }) => {
  const api = page.request
  const { root, id } = await setup(api, 9844)
  const prior = await post(api, root + '/questions', { question: '之前的问题' })
  await page.goto('/workbench/p/' + id)
  await button(page, '打开助手').click()
  const panel = page.getByRole('region', { name: '项目助手' })
  const input = panel.getByLabel('向助手提问')
  await input.fill('已经上线了吗？')
  await button(panel, '收起助手').click()
  const dialog = await searchFor(page, '支付重试')
  await dialog.getByRole('checkbox', { name: /支付重试需求.md.*V3/ }).check()
  await dialog.getByRole('checkbox', { name: /!128/ }).check()
  await button(dialog, '加入当前会话').click({ timeout: 12000 })
  const confirm = dialog.getByRole('region', { name: '确认选材' })
  await expect(confirm).toContainText(prior.id.slice(0, 8))
  await button(confirm, '确认交给助手').click()
  await expect(panel).toContainText('已选 2 项 · 仅使用所选资料')
  await expect(input).toHaveValue('已经上线了吗？')
  const sent = page.waitForRequest('**/questions/selected?background=true')
  await button(panel, '发送问题').click()
  expect((await sent).postDataJSON()).toMatchObject({ conversationId: prior.id, scope: { mode: 'strict' } })
  await expect(panel).toContainText('部署状态未知', { timeout: 12000 })
  await input.fill('保留我的新问题')
  await searchFor(page, '支付重试')
  await dialog.getByRole('checkbox', { name: /支付重试需求.md.*V4/ }).check()
  await button(dialog, '加入当前会话').click()
  await button(confirm, '确认交给助手').click()
  await expect(dialog.getByRole('alert')).toContainText('另开')
  await page.keyboard.press('Escape')
  await expect(input).toHaveValue('保留我的新问题')
  await expect(panel).toContainText('已选 2 项 · 仅使用所选资料')
})

test('固定 A 浏览 B，拒绝混选，B 中撤回和另开都不覆盖 A 的输入', async ({ page }) => {
  const api = page.request
  const { id, root } = await setup(api)
  const prior = await post(api, root + '/questions', { question: '原问题' })
  const b = (await post(api, '/api/projects', { name: '支付 B' })).id
  const documents = '/api/projects/' + b + '/documents'
  const removed = await post(api, documents, { filename: '支付重试临时.md', text: '临时条款' })
  await post(api, documents, { filename: '支付重试新规.md', text: 'B 限定' })
  await page.goto('/workbench/p/' + id)
  await button(page, '打开助手').click()
  const panel = page.getByRole('region', { name: '项目助手' })
  const draft = panel.getByLabel('向助手提问')
  await draft.fill('A 尚未发送')
  await button(panel, '固定会话').click()
  await button(page, '切换工作空间').click()
  await button(page.getByRole('dialog'), '支付 B').click()
  await expect(panel).toContainText('私人会话 · 支付 A')
  const dialog = await searchFor(page, '支付重试')
  const temporary = dialog.getByRole('checkbox', { name: /临时/ })
  await temporary.check()
  await expect(dialog).toContainText('切回')
  await expect(button(dialog, '加入当前会话')).toBeDisabled()
  const a = dialog.getByRole('checkbox', { name: /支付重试需求.md.*V3/ })
  await a.click()
  await expect(a).not.toBeChecked()
  await expect(dialog.getByRole('alert')).toContainText('混选')
  await button(dialog, '新建问答').click()
  expect((await api.delete(documents + '/' + removed.id, { headers: { 'X-Confirm-Version': '1' } })).ok()).toBe(true)
  await expect(dialog).not.toContainText('支付重试临时.md', { timeout: 8000 })
  await expect(dialog.getByRole('alert')).toContainText('重新选择')
  await dialog.getByRole('checkbox', { name: /新规/ }).check()
  await button(dialog, '新建问答').click()
  await button(dialog, '确认交给助手').click()
  await expect(panel).toContainText('私人会话 · 支付 B')
  await expect(panel).toContainText('已选 1 项 · 仅使用所选资料')
  await expect(draft).toHaveValue('')
  await button(page, '切换工作空间').click()
  await button(page.getByRole('dialog'), '支付 A').click()
  await expect(draft).toHaveValue('A 尚未发送')
  await expect(panel).toContainText('原问题')
  expect((await api.get(root + '/conversations/' + prior.id)).ok()).toBe(true)
})

test('同空间另开问答可切回原草稿，删除目标后拒绝交接', async ({ page }) => {
  const api = page.request
  const { id, root } = await setup(api)
  const prior = await post(api, root + '/questions', { question: '保留原会话' })
  await page.goto('/workbench/p/' + id)
  await button(page, '打开助手').click()
  const panel = page.getByRole('region', { name: '项目助手' })
  const input = panel.getByLabel('向助手提问')
  await input.fill('保留未发送内容')
  const dialog = await searchFor(page, '支付重试')
  await dialog.getByRole('checkbox', { name: /支付重试需求.md.*V3/ }).check()
  await button(dialog, '新建问答').click()
  await button(dialog, '确认交给助手').click()
  await expect(input).toHaveValue('')
  await button(panel, '切回原草稿').click({ timeout: 12000 })
  await expect(input).toHaveValue('保留未发送内容')
  await expect(panel).toContainText('保留原会话')
  await searchFor(page, '支付重试')
  await dialog.getByRole('checkbox', { name: /支付重试需求.md.*V3/ }).check()
  await button(dialog, '加入当前会话').click()
  expect((await api.delete(root + '/conversations/' + prior.id)).ok()).toBe(true)
  await button(dialog, '确认交给助手').click()
  await expect(dialog.getByRole('alert')).toContainText('重新选择')
  await expect(dialog).not.toContainText('确认交给助手')
})

test('个人手册单项询问 AI 和多选加入只用当前可问版本，拒绝不兼容的项目资料', async ({ page }) => {
  const api = page.request
  await setup(api)
  const manuals = []
  for (const name of ['入门', '进阶']) {
    const response = await api.post('/api/manuals', { multipart: { file: {
      name: '支付重试' + name + '.md', mimeType: 'text/markdown', buffer: Buffer.from('支付失败后最多重试 3 次。'),
    } } })
    expect(response.status()).toBe(201)
    manuals.push((await response.json()).id)
  }
  await page.goto('/workbench/')
  const dialog = await searchFor(page, '支付重试')
  await dialog.getByRole('button', { name: /入门/ }).click()
  await button(dialog, '询问 AI').click({ timeout: 12000 })
  await expect(dialog.getByRole('region', { name: '确认选材' })).toContainText('个人空间')
  await button(dialog, '确认交给助手').click()
  const panel = page.getByRole('region', { name: '个人手册助手' })
  await expect(panel.getByRole('checkbox', { name: /入门/ })).toBeChecked()
  const input = panel.getByLabel('向助手提问')
  await input.fill('支付失败后最多重试几次？')
  const sent = page.waitForRequest('**/api/questions')
  await button(panel, '发送问题').click()
  expect((await sent).postDataJSON().versions).toEqual({ [manuals[0]]: 1 })
  await expect(panel.getByRole('button', { name: '按当前条件重新生成' })).toBeVisible({ timeout: 15000 })
  await expect(input).toHaveValue('')
  await input.fill('再次提问')
  await searchFor(page, '支付重试')
  await dialog.getByRole('checkbox', { name: /进阶/ }).check()
  await dialog.getByRole('checkbox', { name: /需求.md.*V3/ }).click()
  await expect(dialog.getByRole('alert')).toContainText('混选')
  await button(dialog, '加入当前会话').click()
  await button(dialog, '确认交给助手').click()
  await expect(panel.getByRole('checkbox', { name: /入门/ })).toBeChecked()
  await expect(panel.getByRole('checkbox', { name: /进阶/ })).toBeChecked()
  await expect(input).toHaveValue('再次提问')
})
