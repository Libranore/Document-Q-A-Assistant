import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'

const recent = '/api/workbench/recent'
async function json(response) {
  expect(response.status(), await response.text()).toBe(200)
  return response.json()
}
const post = (api, path, data = {}) => api.post(path, { data }).then(json)
const list = api => api.get(recent).then(json)
const register = api => post(api, '/api/accounts', { account: 'resume-' + randomUUID(), password: 'synthetic-only' })

async function setup(owner, reader) {
  await register(owner)
  const { id: project } = await post(owner, '/api/projects', { name: '现场核对' })
  const root = '/api/projects/' + project
  const { account } = await register(reader)
  const join = async () => {
    await post(owner, root + '/members', { account })
    await post(reader, root + '/accept')
  }
  await join()
  const doc = await post(owner, root + '/documents', { filename: '原稿.md', text: '首版内容\n'.repeat(180) })
  const publish = () => post(owner, root + '/documents/' + doc.id + '/versions', { filename: '新版.md', text: '新版内容' })
  const remove = async () => expect((await owner.delete(root + '/members/' + account)).ok()).toBeTruthy()
  return { project, root, doc, publish, join, remove }
}

test('最近记录按本人和空间隔离，旧版本可查，撤权再加入也不能打开旧链接', async ({ request: owner, page }) => {
  const reader = page.request
  const { project, doc, publish, join, remove } = await setup(owner, reader)
  const location = { project, kind: 'document', id: doc.id, version: 1, offset: 120 }
  await post(reader, recent, { ...location, draft: '绝不保存的草稿', question: '绝不保存的问题' })
  await post(reader, recent, { ...location, offset: 480 })
  const saved = await list(reader)
  expect(saved).toMatchObject([{ ...location, offset: 480, title: '原稿.md', latest: 1 }])
  expect(JSON.stringify(saved)).not.toContain('绝不保存')
  const path = recent + '/' + saved[0].key
  expect(await list(owner)).toEqual([])
  expect((await owner.get(path)).status()).toBe(404)
  expect((await reader.post(recent, { data: { ...location, project: randomUUID() } })).status()).toBe(404)
  await publish()
  expect(await reader.get(path).then(json)).toMatchObject({ version: 1, latest: 2 })
  await remove()
  expect(await list(reader)).toEqual([])
  expect((await reader.get(path)).status()).toBe(404)
  await join()
  expect((await reader.get(path)).status()).toBe(404)
})

test('窄屏主动恢复先复核版本，保持阅读位置，历史后退重新验权', async ({ request: owner, page }) => {
  const { project, publish, remove } = await setup(owner, page.request)
  await page.setViewportSize({ width: 390, height: 780 })
  await page.goto('/workbench/p/' + project + '?view=library')
  await page.getByRole('button', { name: '项目根目录' }).click()
  await page.getByRole('button', { name: '版本记录' }).click()
  await page.getByRole('button', { name: '查看 V1 原文' }).click()
  const original = page.locator('pre').filter({ hasText: '首版内容' })
  await expect(original).toBeVisible()
  await original.evaluate(node => { node.closest('.overflow-auto').scrollTop = 615 })
  await expect.poll(async () => (await list(page.request))[0]?.offset).toBe(615)
  expect((await list(page.request))[0].filtered).toBe(true)
  await publish()
  await page.goto('/workbench/')
  await expect(original).toHaveCount(0)
  await page.getByRole('button', { name: /原稿.md/ }).click()
  await expect(original).toHaveCount(0)
  await page.getByRole('button', { name: '继续查看 V1' }).click()
  await expect(original).toBeVisible()
  await expect.poll(() => original.evaluate(node => node.closest('.overflow-auto').scrollTop)).toBe(615)
  await expect(page.locator('button').filter({ hasText: '项目根目录' })).toHaveAttribute('aria-pressed', 'true')
  const checked = page.waitForResponse(response => response.url().includes(recent + '/') &&
    response.request().method() === 'GET' && response.ok())
  await publish()
  await checked
  await expect(original).toBeVisible()
  expect(await original.evaluate(node => node.closest('.overflow-auto').scrollTop)).toBe(615)
  await page.goBack()
  await remove()
  await page.goForward()
  await expect(page.getByText('无法访问该项目。')).toBeVisible()
  await expect(page.getByText(/原稿.md|首版内容/)).toHaveCount(0)
})

test('交付任务从搜索面板最近访问回到项目摘要，保持只预览', async ({ request: owner, page }) => {
  const { root, project } = await setup(owner, page.request)
  const repo = 'delivery/resume-' + randomUUID().replaceAll('-', '')
  await post(owner, root + '/repository', { repository: repo })
  await post(owner, root + '/connection', { token: 'full-' + repo })
  await owner.post('http://127.0.0.1:18173/delivery-stage', { params: { repo, stage: 'failed' } })
  const task = await post(owner, root + '/tasks', { issue: 17, mr: 8, environment: 'production' })
  await page.goto('/workbench/p/' + project)
  await page.getByRole('button', { name: '查看摘要' }).click()
  const dialog = page.getByRole('dialog', { name: '任务摘要' })
  await expect(dialog).toContainText(task.id.slice(0, 8))
  await expect.poll(async () => (await list(page.request))[0]?.id).toBe(task.id)
  await page.goto('/workbench/')
  await expect(page.getByRole('button', { name: '全局搜索' })).toBeVisible()
  await page.keyboard.press('Control+k')
  await page.getByRole('dialog', { name: '全局搜索' }).getByRole('button', { name: new RegExp('交付任务 · ' + task.id.slice(0, 8)) }).click()
  await expect(dialog).toContainText(task.id.slice(0, 8))
  await expect(dialog).toContainText('仅预览')
  await expect(page).toHaveURL(new RegExp('/p/' + project))
})

test('恢复本人项目会话不保存问题或草稿，GitLab 撤权后拒绝再打开', async ({ page, request: other }) => {
  const api = page.request
  const { root, project } = await setup(api, other)
  await post(api, '/api/gitlab/token', { token: 'pat-919' })
  await post(api, root + '/repositories', { repositoryIds: [31, 21] })
  const question = 'team/pay !12 正式环境支付失败后最多重试几次？'
  const chat = await post(api, root + '/questions', { question, scope: { repositoryId: 21 } })
  expect((await api.post(root + '/conversations/' + chat.id + '/organization', { data: { favorite: true, revision: 0 } })).status()).toBe(204)
  await page.goto('/workbench/p/' + project + '?view=history')
  await page.getByRole('button', { name: '仅看收藏' }).click()
  await page.getByRole('button', { name: question, exact: true }).click()
  await expect(page.getByRole('main')).toContainText('21 次')
  await page.getByLabel('你的问题').fill('保密未发送的草稿')
  await expect.poll(async () => (await list(api))[0]?.id).toBe(chat.id)
  const saved = await list(api)
  expect(JSON.stringify(saved)).not.toMatch(/保密未发送|team.pay|最多重试/)
  expect((await other.post(recent, { data: { kind: 'conversation', id: chat.id, project } })).status()).toBe(404)
  await page.goto('/workbench/')
  await page.getByRole('button', { name: /项目会话/ }).click()
  await expect(page.getByRole('main')).toContainText('21 次')
  await expect(page.getByRole('button', { name: '仅看收藏' })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByLabel('你的问题')).toHaveValue('')
  const revoke = 'http://127.0.0.1:18173/source-state?user=919&repo=21&mode=revoke'
  await api.post(revoke)
  try {
    expect(await list(api)).toEqual([])
    expect((await api.get(recent + '/' + saved[0].key)).status()).toBe(404)
    await page.reload()
    await expect(page.getByRole('alert').filter({ hasText: '原位置已不可用' })).toBeVisible()
    await expect(page.locator('body')).not.toContainText('21 次')
  } finally { await api.delete(revoke) }
})

test('个人手册归档后拒绝旧位置，旧链接重新登录默认回个人概览', async ({ page }) => {
  const api = page.request
  const { account } = await register(api)
  async function upload(id) {
    const path = '/api/manuals' + (id ? '/' + id + '/versions' : '')
    const result = await api.post(path, { multipart: { file: {
      name: '个人收款.md', mimeType: 'text/markdown', buffer: Buffer.from('收款确认说明'),
    } } })
    expect(result.status()).toBe(201)
    const manual = await result.json()
    await expect.poll(async () => (await api.get('/api/manuals/' + manual.id).then(json)).latestAvailableVersion?.number,
      { timeout: 12000 }).toBe(id ? 2 : 1)
    return manual.id
  }
  const id = await upload()
  await page.goto('/workbench/?view=library')
  await page.getByRole('button', { name: '版本记录' }).click()
  await page.getByRole('button', { name: '查看 V1 原文' }).click()
  await expect.poll(async () => (await list(api))[0]?.id).toBe(id)
  const [{ key }] = await list(api)
  const old = '/workbench/?view=library&resume=' + key
  await page.goto(old)
  await expect(page.getByRole('dialog')).toContainText('收款确认说明')
  await page.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(page).toHaveURL(/view=library$/)
  await page.reload()
  await expect(page.getByRole('button', { name: '版本记录' })).toBeVisible()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.getByRole('button', { name: '退出登录' }).click()
  await expect(page.getByLabel('账号')).toBeVisible()
  await page.goto(old)
  await page.getByLabel('账号').fill(account)
  await page.getByLabel('密码').fill('synthetic-only')
  await page.getByRole('button', { name: '登录' }).click()
  await expect(page.getByRole('heading', { name: '工作概览' })).toBeVisible()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  const question = '收款确认说明是什么？'
  expect((await api.post('/api/questions', { data: { question, manualIds: [id] } })).ok()).toBe(true)
  const [conversation] = await api.get('/api/conversations').then(json)
  await page.goto('/workbench/?view=history')
  await page.getByRole('button', { name: question, exact: true }).click()
  await expect.poll(async () => (await list(api))[0]?.id).toBe(conversation.id)
  await page.goto('/workbench/')
  await page.getByRole('button', { name: /个人会话/ }).click()
  await expect(page.getByRole('region', { name: '当前会话' })).toContainText(question)
  const [chat] = await list(api)
  expect((await api.delete('/api/conversations/' + conversation.id)).ok()).toBe(true)
  expect((await api.get(recent + '/' + chat.key)).status()).toBe(404)
  await upload(id)
  await post(api, '/api/manuals/' + id + '/versions/1/archive')
  expect(await list(api)).toEqual([])
  expect((await api.get(recent + '/' + key)).status()).toBe(404)
})
