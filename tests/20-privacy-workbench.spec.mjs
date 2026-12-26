import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'

async function post(api, path, data) {
  const response = await api.post(path, { data })
  expect(response.status(), await response.text()).toBe(200)
  return response.json()
}
const register = api => post(api, '/api/accounts', { account: 'privacy-' + randomUUID(), password: 'synthetic-only' })

test('私人历史仅本人能删，在途模型迟到不能恢复旧链接或继续原会话', async ({ page, request }) => {
  const api = page.request
  await register(api)
  await register(request)
  const upload = await api.post('/api/manuals', { multipart: { file: {
    name: '回调.md', mimeType: 'text/markdown', buffer: Buffer.from('支付回调最多重试 3 次。'),
  } } })
  const { id } = await upload.json()
  await expect.poll(async () => (await (await api.get('/api/manuals/' + id)).json()).latestAvailableVersion?.number).toBe(1)
  const data = { question: '支付回调重试次数、重试间隔？渐进完成' + randomUUID(), manualIds: [id] }
  const running = api.post('/api/questions', { data })
  const list = async () => (await api.get('/api/conversations')).json()
  await expect.poll(async () => (await list()).length).toBe(1)
  const [{ id: conversationId }] = await list()
  const path = '/api/conversations/' + conversationId
  expect((await request.delete(path)).status()).toBe(404)
  expect((await api.delete(path)).status()).toBe(204)
  await running
  expect(await list()).toEqual([])
  expect((await api.get(path)).status()).toBe(404)
  expect((await api.post('/api/questions', { data: { ...data, conversationId } })).status()).toBe(404)
})

test('删除项目会话同时清除追问和引用，其他成员不能删除，独立共享版本仍可读', async ({ page, request }) => {
  const api = page.request
  const { account } = await register(request)
  await register(api)
  const root = '/api/projects/' + (await post(api, '/api/projects', { name: '支付' })).id
  await post(api, root + '/members', { account })
  await post(request, root + '/accept', {})
  const doc = await post(api, root + '/documents', { filename: '范围.md', text: '正式环境支付失败后最多重试 3 次。' })
  const question = '正式环境支付失败后最多重试几次？'
  const scope = { repositoryId: 0, pages: [{ document: doc.id, version: 1 }] }
  const first = await post(api, root + '/questions', { question, scope })
  const follow = await post(api, root + '/questions', { question: '几次？', conversationId: first.id })
  const path = root + '/conversations/'
  expect((await request.delete(path + first.id)).status()).toBe(404)
  const removed = await api.delete(path + follow.id)
  expect(removed.status()).toBe(200)
  expect((await removed.json()).sort()).toEqual([first.id, follow.id].sort())
  for (const url of [path + first.id, path + follow.id, first.citations[0].href])
    expect((await api.get(url)).status()).toBe(404)
  expect((await api.post(root + '/questions', { data: { question, conversationId: first.id } })).status()).toBe(404)
  expect((await post(api, root + '/questions', { question, scope })).answer).toContain('3 次')
})

test('助手明确关联历史，摘要标明来源，确认删除后同账号其他标签清空草稿', async ({ page, context }, info) => {
  const api = page.request
  await register(api)
  const project = await post(api, '/api/projects', { name: '支付' })
  const root = '/api/projects/' + project.id
  const doc = await post(api, root + '/documents', { filename: '范围.md', text: '正式环境支付失败后最多重试 3 次。' })
  const question = '正式环境支付失败后最多重试几次？'
  await post(api, root + '/questions', { question, scope: { repositoryId: 0, pages: [{ document: doc.id, version: 1 }] } })
  const other = await context.newPage()
  const button = (p, name) => p.getByRole('button', { name, exact: true })
  for (const p of [page, other]) {
    await p.goto('/workbench/p/' + project.id)
    await button(p, '打开助手').click()
    await expect(p.getByRole('heading', { name: question })).toBeVisible()
  }
  await other.getByLabel('向助手提问').fill('私密草稿')
  await button(page, '新对话').click()
  await page.getByText('关联历史会话', { exact: true }).click()
  await button(page, question).click()
  await page.getByText('会话摘要', { exact: true }).click()
  await expect(page.getByText('历史讨论不能证明交付', { exact: false })).toBeVisible()
  await expect(page.getByRole('definition').filter({ hasText: 'V1' }).first()).toBeVisible()
  await page.screenshot({ path: info.outputPath('summary.png') })
  await button(page, '删除会话').click()
  await expect(page.getByRole('dialog')).toContainText('共享版本')
  await button(page, '取消').click()
  await button(page, '删除会话').click()
  await button(page, '确认删除').click()
  await expect(other.getByLabel('向助手提问')).toHaveValue('')
  for (const p of [page, other]) await expect(p.getByText(question)).toHaveCount(0)
})

test('已保存的部署问答可以继续并保留追问链，删除后整链失效', async ({ request: api }) => {
  test.setTimeout(80000)
  await register(api)
  const repo = 'delivery/history-' + randomUUID().replaceAll('-', '')
  const root = '/api/projects/' + (await post(api, '/api/projects', { name: '核对' })).id
  await post(api, root + '/repository', { repository: repo })
  await post(api, root + '/connection', { token: 'full-' + repo })
  expect((await api.post('http://127.0.0.1:18173/delivery-stage', { params: { repo, stage: 'failed' } })).ok()).toBeTruthy()
  await post(api, root + '/tasks', { issue: 17, mr: 8, environment: 'production' })
  const question = '上线了吗？'
  const first = await post(api, root + '/questions', { question, scope: { mr: 8 } })
  expect(first.deliverySources.length).toBeGreaterThan(0)
  const next = await post(api, root + '/questions', { question, conversationId: first.id })
  expect(next.previousId).toBe(first.id)
  expect(next.deliverySources.length).toBeGreaterThan(0)
  expect((await api.delete(root + '/conversations/' + next.id)).ok()).toBe(true)
  expect((await api.get(root + '/conversations/' + first.id)).status()).toBe(404)
})
