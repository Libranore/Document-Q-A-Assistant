import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'

async function post(api, path, data) {
  const response = await api.post(path, { data })
  expect(response.status(), path).toBe(200)
  return response.json()
}

async function register(api) {
  const account = 'fb-' + randomUUID()
  await post(api, '/api/accounts', { account, password: 'synthetic-only' })
  return account
}

async function setup(api) {
  await register(api)
  const root = '/api/projects/' + (await post(api, '/api/projects', { name: '遗漏核实' })).id
  const question = '退款失败后需要人工处理吗？'
  const chat = await post(api, root + '/questions', { question, scope: { repositoryId: 0 } })
  return { root, chat, question, turn: root + '/conversations/' + chat.id }
}

test('S7 仅本人可反馈，后续回答不改变原回执和原答', async ({ request, playwright, baseURL }) => {
  const { root, chat, question, turn } = await setup(request)
  const next = await post(request, root + '/questions', { question, scope: { repositoryId: 0 } })
  const data = { vote: 'down', category: '遗漏', note: '遗漏 !64，内部说明不回显' }
  const receipt = await post(request, turn + '/feedback', data)
  expect(receipt).toEqual({ id: expect.any(String), turn: chat.id })
  expect((await (await request.get(turn)).json()).answer).toEqual(chat.answer)
  const second = await post(request, root + '/conversations/' + next.id + '/feedback', { vote: 'up' })
  expect(second.turn).toBe(next.id)
  expect(second.id).not.toBe(receipt.id)
  expect((await request.post(turn + '/feedback', { data: { ...data, category: '未知类型' } })).status()).toBe(400)
  const guest = await playwright.request.newContext({ baseURL })
  try {
    await post(request, root + '/members', { account: await register(guest) })
    await post(guest, root + '/accept', {})
    expect((await guest.post(turn + '/feedback', { data })).status()).toBe(404)
  } finally { await guest.dispose() }
})

test('已选纠错证据在提交时重新授权，拒绝撤回版本和伪造仓库', async ({ request }) => {
  const { root, turn } = await setup(request)
  const uploaded = await post(request, root + '/documents', { filename: '遗漏核对.md', text: '合并请求 !64 已增加退款重试。' })
  const evidence = { document: uploaded.id, version: 1 }
  const data = { vote: 'down', category: '遗漏', evidence }
  await post(request, turn + '/feedback', data)
  const removed = await request.delete(root + '/documents/' + uploaded.id, { headers: { 'X-Confirm-Version': '1' } })
  expect(removed.status()).toBe(204)
  const submit = evidence => request.post(turn + '/feedback', { data: { ...data, evidence } })
  expect((await submit(evidence)).status()).toBe(404)
  expect((await submit({ repositoryId: 42, mr: 64, sha: 'a'.repeat(40) })).status()).toBe(404)
  expect((await submit({ url: 'https://invalid.example/private' })).status()).toBe(400)
  expect((await (await request.get(root + '/documents')).json())).toEqual([])
})

test('个人回答只接受本人的可读版本，反馈不修改对话', async ({ page, request }) => {
  const api = page.request
  await register(api)
  await register(request)
  async function upload(client) {
    const res = await client.post('/api/manuals', { multipart: { file: {
      name: '重试.md', mimeType: 'text/markdown', buffer: Buffer.from('支付回调最多重试 3 次。'),
    } } })
    const { id } = await res.json()
    await expect.poll(async () => (await (await client.get('/api/manuals/' + id)).json()).latestAvailableVersion?.number).toBe(1)
    return { document: id, version: 1 }
  }
  const evidence = await upload(api)
  const foreign = await upload(request)
  const question = '支付回调最多重试多少次？'
  await api.post('/api/questions', { data: { question, manualIds: [evidence.document] } })
  const [chat] = await (await api.get('/api/conversations')).json()
  const path = '/api/conversations/' + chat.id
  const before = await (await api.get(path)).json()
  const feedback = path + '/turns/' + before[0].id + '/feedback'
  const data = { vote: 'up', evidence }
  expect((await request.post(feedback, { data })).status()).toBe(404)
  expect((await api.post(feedback, { data: { ...data, evidence: foreign } })).status()).toBe(404)
  expect((await post(api, feedback, data)).turn).toBe(before[0].id)
  expect(await (await api.get(path)).json()).toEqual(before)
})

test('S7 点踩说明可修正，撤权后去掉失效证据再交，显示本轮回执', async ({ page }, info) => {
  const api = page.request
  const { root, question, turn } = await setup(api)
  const { id } = await post(api, root + '/documents', { filename: '补充说明.md', text: '!64 说明退款重试。' })
  await page.goto('/workbench/p/' + root.split('/').at(-1) + '?view=history')
  await page.getByRole('region', { name: '项目问答历史' }).getByRole('button', { name: question, exact: true }).click()
  const article = page.getByRole('article', { name: '当前会话' }).first()
  await article.getByRole('button', { name: '点踩' }).click({ timeout: 4000 })
  const form = page.getByRole('dialog', { name: '反馈这条回答' })
  await form.getByLabel('问题类别').selectOption('遗漏')
  await form.getByLabel('补充说明').fill('请核对遗漏的 !64')
  await form.getByRole('button', { name: '附上正确资料' }).click()
  await form.getByLabel('正确资料版本').selectOption({ label: '补充说明.md · V1' })
  await form.screenshot({ path: info.outputPath('feedback.png') })
  expect((await api.delete(root + '/documents/' + id, { headers: { 'X-Confirm-Version': '1' } })).status()).toBe(204)
  const submit = form.getByRole('button', { name: '提交反馈' })
  await submit.click()
  await expect(form.getByRole('alert')).toContainText('不可读')
  await expect(form.getByLabel('补充说明')).toHaveValue('请核对遗漏的 !64')
  await expect(form).not.toContainText('补充说明.md')
  const sent = page.waitForRequest(req => req.url().endsWith(turn + '/feedback'))
  await submit.click()
  expect((await sent).postDataJSON()).toEqual({ vote: 'down', category: '遗漏', note: '请核对遗漏的 !64' })
  await expect(article).toContainText('反馈已收到')
  await expect(form).toBeHidden()
})
