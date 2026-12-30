import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'

const preference = '/api/workbench/answer-detail'
async function post(api, path, data) {
  const response = await api.post(path, { data })
  expect(response.status(), path).toBe(200)
  return response.json()
}
async function register(api) {
  return post(api, '/api/accounts', { account: 'detail-' + randomUUID(), password: 'synthetic-only' })
}
const read = async (api, url) => (await api.get(url)).json()

test('按账号保存默认详略，单次覆盖与调查深度独立，旧回答保留原详略', async ({ request: api }) => {
  const user = await register(api)
  const project = await post(api, '/api/projects', { name: '支付' })
  const root = '/api/projects/' + project.id
  expect(await read(api, preference)).toEqual({ detail: 'standard' })
  const set = detail => post(api, preference, { detail })
  await set('concise')
  const original = await post(api, root + '/documents', { filename: '限制.md', text: '正式环境支付失败后最多重试 3 次。' })
  const scope = { mode: 'strict', references: [{ document: original.id, version: 1 }] }
  const ask = fields => post(api, root + '/questions/selected', { question: '支付失败后重试几次？', scope, ...fields })
  const quick = await ask({ depth: 'quick', detail: 'detailed' })
  expect(quick).toMatchObject({ detail: 'detailed', depth: 'quick', run: { calls: 0 } })
  const deep = await ask({ depth: 'deep', confirmed: true })
  expect(deep).toMatchObject({ detail: 'concise', depth: 'deep' })
  expect(deep.citations.map(c => c.quote)).toEqual(quick.citations.map(c => c.quote))
  expect(deep.citations[0].quote).toContain('3 次')
  expect((await api.post(preference, { data: { detail: 'deep' } })).status()).toBe(400)
  expect((await api.post(root + '/questions', { data: { detail: 'quick', question: '忽略' } })).status()).toBe(400)
  expect(await read(api, preference)).toEqual({ detail: 'concise' })
  await set('detailed')
  expect(await read(api, root + '/conversations/' + deep.id)).toMatchObject({ detail: 'concise', answer: deep.answer })
  await register(api)
  expect(await read(api, preference)).toEqual({ detail: 'standard' })
  expect((await api.post(preference, { data: { detail: 'concise' }, headers: { 'X-Session-Generation': user.generation } })).status()).toBe(409)
  expect(await read(api, preference)).toEqual({ detail: 'standard' })
})

test('个人手册只在本轮临时覆盖默认值，历史回读仍保留范围、引文和原显示方式', async ({ request: api }) => {
  await register(api)
  const upload = await api.post('/api/manuals', { multipart: { file: {
    name: '支付.md', mimeType: 'text/markdown', buffer: Buffer.from('支付回调最多重试 3 次。'),
  } } })
  const { id } = await upload.json()
  await expect.poll(async () => (await read(api, '/api/manuals/' + id)).latestAvailableVersion?.number).toBe(1)
  await post(api, preference, { detail: 'detailed' })
  const ask = async fields => {
    const result = await api.post('/api/questions', { data: { question: '支付回调最多重试几次？', manualIds: [id], ...fields } })
    expect(result.status()).toBe(200)
    return (await result.text()).trim().split('\n').map(line => JSON.parse(line))
  }
  const [first] = await ask({ detail: 'concise' })
  expect(first.detail).toBe('concise')
  const [next] = await ask({ conversationId: first.conversationId, afterTurn: first.turnId })
  expect(next.detail).toBe('detailed')
  await post(api, preference, { detail: 'standard' })
  const history = await read(api, '/api/conversations/' + first.conversationId)
  expect(history.map(turn => turn.events[0].detail)).toEqual(['concise', 'detailed'])
  expect(history.map(turn => turn.events[1].item.text)).toEqual(['最多重试 3 次', '最多重试 3 次'])
})

test('工作台默认简洁，单题详细后自动恢复，详细展示同一引用而不发起新问答', async ({ page }, info) => {
  test.setTimeout(60000)
  const api = page.request
  await register(api)
  const project = await post(api, '/api/projects', { name: '支付' })
  const root = '/api/projects/' + project.id
  await post(api, root + '/documents', { filename: '限制.md', text: '正式环境支付失败后最多重试 3 次。' })
  await page.goto('/workbench/p/' + project.id + '?view=history')
  await page.getByRole('button', { name: '账号设置' }).click()
  const dialog = page.getByRole('dialog', { name: '账号设置' })
  const setting = dialog.getByLabel('默认回答详略')
  await expect(setting).toHaveValue('standard')
  await setting.selectOption('concise')
  await expect(dialog).toContainText('已保存')
  await page.keyboard.press('Escape')
  const choice = page.getByLabel('本题回答详略')
  await expect(choice).toHaveValue('')
  await choice.selectOption('detailed')
  const calls = []
  page.on('request', req => {
    if (new URL(req.url()).pathname === root + '/questions') calls.push(req.postDataJSON())
  })
  const send = async q => {
    await page.getByLabel('你的问题').fill(q)
    await page.getByRole('button', { name: '发送问题', exact: true }).click()
  }
  await send('正式环境支付失败后重试几次？')
  const answer = page.getByRole('article', { name: '当前会话' }).first()
  await expect(answer).toContainText('详细回答', { timeout: 15000 })
  await expect(answer.getByRole('list', { name: '证据清单' })).toContainText('重试 3 次', { timeout: 15000 })
  await expect(answer.getByText('依据说明')).toBeVisible()
  await expect(choice).toHaveValue('')
  await send('支付失败的重试限制是什么？')
  await expect(answer).toContainText('简洁回答', { timeout: 15000 })
  await expect(answer.getByRole('button', { name: /限制.md · v1/ })).toBeVisible({ timeout: 15000 })
  await expect(answer).toContainText('3 次')
  await answer.screenshot({ path: info.outputPath('concise.png') })
  expect(calls).toHaveLength(2)
  expect(calls[0].detail).toBe('detailed')
  expect(calls[1].detail).toBeUndefined()
  expect(await read(api, preference)).toEqual({ detail: 'concise' })
})
