import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'

async function post(api, url, data) {
  const response = await api.post(url, { data })
  expect(response.status(), await response.text()).toBe(200)
  return response.json()
}

async function register(api) {
  const account = 'knowledge-' + randomUUID()
  await post(api, '/api/accounts', { account, password: 'synthetic-only' })
  return account
}

async function discussion(api) {
  const account = await register(api)
  const root = '/api/projects/' + (await post(api, '/api/projects', { name: '支付项目' })).id
  const filename = '支付规则.md'
  const source = await post(api, root + '/documents', { filename, text: '# 支付规则\n\n支付失败后重试 3 次。' })
  const question = '支付失败后重试几次？'
  const chat = await post(api, root + '/questions/selected', {
    question, scope: { mode: 'strict', references: [{ document: source.id, version: 1 }] },
  })
  const path = root + '/conversations/' + chat.id + '/knowledge'
  const citation = chat.citations[0].href.split('/').pop()
  const read = () => api.get(path + '?citation=' + citation)
  return { account, root, source, question, chat, path, read }
}

test('Q53 选取一项公开依据拟稿，未确认或贴入私有片段时不写入共享目录', async ({ request }) => {
  const { root, read, path, account } = await discussion(request)
  const result = await read()
  expect(result.status()).toBe(200)
  const draft = await result.json()
  expect(draft).toMatchObject({ author: account, version: 1, filename: '支付规则.md' })
  expect(draft.conclusion).toContain('支付失败后重试 3 次')
  expect(JSON.stringify(draft)).not.toContain('支付失败后重试几次？')
  expect((await request.post(path, { data: draft })).status()).toBe(400)
  for (const key of ['question', 'conclusion', 'scope']) {
    const data = { ...draft, confirmed: true, [key]: '私有 MR !64 绝密片段' }
    expect((await request.post(path, { data })).status()).toBe(400)
  }
  expect(await (await request.get(root + '/documents')).json()).toHaveLength(1)
})

test('Q53 核对读者后并发发布只得到一个版本，删除会话不影响知识，源版本撤回后乙不再能读', async ({ request, playwright, baseURL }) => {
  const { root, source, read, path, chat, account } = await discussion(request)
  const guest = await playwright.request.newContext({ baseURL })
  try {
    const member = await register(guest)
    const original = await (await read()).json()
    await post(request, root + '/members', { account: member })
    await post(guest, root + '/accept', {})
    expect((await request.post(path, { data: { ...original, confirmed: true } })).status()).toBe(409)
    const draft = await (await read()).json()
    expect(draft.readers).toBe(2)
    const data = { ...draft, confirmed: true, conclusion: '重试 3 次', author: '冒名者', filename: '私人文档.md' }
    expect((await guest.post(path, { data })).status()).toBe(404)
    const [one, two] = await Promise.all([post(request, path, data), post(request, path, data)])
    expect(one).toEqual(two)
    expect(one.version).toBe(1)
    expect(await (await guest.get(root + '/documents')).json()).toHaveLength(2)
    const url = root + '/documents/' + one.id + '/versions/1'
    const body = (await (await guest.get(url)).json()).text
    for (const part of [data.question, data.conclusion, draft.scope, '支付规则.md', 'V1', account, '确认时间']) {
      expect(body).toContain(part)
    }
    expect(body).not.toMatch(/冒名者|私人文档|支付失败后重试 3 次/)
    expect((await request.delete(root + '/conversations/' + chat.id)).ok()).toBe(true)
    expect((await (await guest.get(url)).json()).text).toBe(body)
    expect((await request.delete(root + '/documents/' + source.id, { headers: { 'X-Confirm-Version': '1' } })).status()).toBe(204)
    expect((await guest.get(url)).status()).toBe(404)
    expect(await (await guest.get(root + '/documents')).json()).toEqual([])
    const selected = { mode: 'strict', references: [{ document: one.id, version: 1 }] }
    expect((await guest.post(root + '/questions/selected', { data: { question: '重试几次？', scope: selected } })).ok()).toBe(false)
  } finally { await guest.dispose() }
})

test('Q53 浏览器审阅单项讨论，可取消、编辑、确认并在共享目录查到指定版本', async ({ page }, info) => {
  const { root, question, source } = await discussion(page.request)
  await page.goto('/workbench/p/' + root.split('/').at(-1) + '?view=history')
  await page.getByRole('region', { name: '项目问答历史' }).getByRole('button', { name: question, exact: true }).click()
  const trigger = page.getByRole('button', { name: '整理团队知识' })
  const dialog = page.getByRole('dialog', { name: '整理团队知识' })
  async function prepare() {
    await trigger.click()
    await dialog.getByRole('button', { name: /支付规则.md/ }).click()
    await expect(dialog.getByLabel('核实结论')).toHaveValue(/支付失败后重试 3 次/)
  }
  await prepare()
  await dialog.getByRole('button', { name: '取消' }).click()
  await expect(trigger).toBeFocused()
  expect(await (await page.request.get(root + '/documents')).json()).toHaveLength(1)
  await prepare()
  await expect(dialog).toContainText('支付规则.md · V1')
  await expect(dialog).toContainText('当前 1 人')
  const publish = dialog.getByRole('button', { name: '发布 V1' })
  await expect(publish).toBeDisabled()
  await dialog.getByLabel('核实结论').fill('重试 3 次')
  await dialog.getByRole('checkbox').check()
  await dialog.screenshot({ path: info.outputPath('knowledge.png') })
  await publish.click()
  await expect(dialog).toContainText('已发布')
  const docs = await (await page.request.get(root + '/documents')).json()
  expect(docs.find(d => d.id !== source.id)).toMatchObject({ knowledge: true, version: 1 })
})
