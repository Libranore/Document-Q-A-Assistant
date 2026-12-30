import { test, expect } from '@playwright/test'
import { randomUUID, createHash } from 'node:crypto'
import { startApp, stop } from './runtime-app.mjs'
import { startRedis } from './redis-server.mjs'

const base = 'http://127.0.0.1:18638'
const diagnostics = base + '/api/workbench/diagnostics/feedback'
const secret = randomUUID()
const writeKey = randomUUID()
const headers = { 'X-Diagnostic-Key': secret }
const redact = value => createHash('sha256').update(value).digest('hex')
let app, redis

test.beforeAll(async ({ request }) => {
  redis = startRedis(18637)
  app = startApp(18638, 18637, {
    MANUAL_MODEL_OPS_KEY: secret, MANUAL_FEEDBACK_REVIEW_KEY: writeKey, DELIVERY_MODEL_LIMIT: '100',
  })
  await expect.poll(async () => (await request.get(base + '/projects.html').catch(() => null))?.status(),
    { timeout: 25000 }).toBe(200)
})
test.afterAll(async () => { await stop(app); await stop(redis) })

async function post(api, path, data) {
  const response = await api.post(path, { data })
  expect(response.status(), path).toBe(200)
  return response.json()
}
async function register(api) {
  const account = 'maint-' + randomUUID()
  await post(api, base + '/api/accounts', { account, password: 'synthetic-only' })
  return account
}
async function setup(api) {
  const account = await register(api)
  const { id } = await post(api, base + '/api/projects', { name: '隔离回归' })
  const project = base + '/api/projects/' + id
  const doc = await post(api, project + '/documents', { filename: 'private-name.md', text: '支付失败后重试 3 次。' })
  const extra = await post(api, project + '/documents', { filename: 'missing-64.md', text: '合并请求 !64 增加了退款重试。' })
  const chat = await post(api, project + '/questions/selected', {
    question: '支付失败后重试几次？', scope: { mode: 'strict', references: [{ document: doc.id, version: 1 }] },
  })
  const receipt = await post(api, project + '/conversations/' + chat.id + '/feedback', {
    vote: 'down', category: '遗漏', note: '内部说明 !64', evidence: { document: extra.id, version: 1 },
  })
  return { account, id, chat, extra, receipt, url: diagnostics + '/' + receipt.id + '?project=' + id }
}

test('S7 反馈诊断同时校验维护权限和项目成员，原始问题、证据和说明不进入响应', async ({ request, page }) => {
  const { account, id, chat, extra, receipt, url } = await setup(request)
  expect((await request.get(url)).status()).toBe(403)
  expect((await request.get(url, { headers: { 'X-Diagnostic-Key': writeKey } })).status()).toBe(403)
  const member = await register(page.request)
  expect((await page.request.get(url, { headers })).status()).toBe(404)
  const other = await post(request, base + '/api/projects', { name: '另一项目' })
  expect((await request.get(url.replace(id, other.id), { headers })).status()).toBe(404)
  const result = await request.get(url, { headers })
  expect(result.status()).toBe(200)
  expect(result.headers()['cache-control']).toContain('no-store')
  const row = await result.json()
  expect(row).toMatchObject({ id: receipt.id, turn: chat.id, category: '遗漏', project: id,
    finding: '范围筛选', versions: { retrieval: 'project-4' }, records: [] })
  expect(row.path).toEqual({ readable: '未命中', scoped: '未命中', retrieved: '未命中', ranked: '未命中', cited: '未命中' })
  expect(row.references.length).toBeGreaterThan(0)
  expect(row.stages.length).toBeGreaterThan(0)
  for (const text of [account, extra.id, chat.question, '内部说明', 'private-name', 'missing-64', secret])
    expect(JSON.stringify(row)).not.toContain(text)
  const root = base + '/api/projects/' + id
  await post(request, root + '/members', { account: member })
  await post(page.request, root + '/accept', {})
  expect((await page.request.get(url)).status()).toBe(403)
  expect((await page.request.get(url, { headers })).status()).toBe(200)
  expect((await request.delete(root + '/members/' + member)).ok()).toBe(true)
  expect((await page.request.get(url, { headers })).status()).toBe(404)
  const noEvidence = await post(request, root + '/conversations/' + chat.id + '/feedback', { vote: 'up' })
  const unknown = await (await request.get(url.replace(receipt.id, noEvidence.id), { headers })).json()
  expect(unknown.finding).toBe('待查')
  expect(unknown.path).toEqual({})
  const list = diagnostics + '?project=' + id
  expect((await request.get(list)).status()).toBe(403)
  expect(await (await request.get(list, { headers })).json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: receipt.id })]))
})

test('S7 合成遗漏演练只打分，人工确认后独立授权记录所属项目的脱敏回归', async ({ request }) => {
  const { url, id, receipt } = await setup(request)
  const path = diagnostics + '/' + receipt.id
  const sample = { cause: '范围筛选', scenario: '严格选材', before: '遗漏', after: '已覆盖', check: '通过' }
  const preview = data => request.post(path + '/preview?project=' + id, { data, headers })
  const save = (data, auth = { ...headers, 'X-Feedback-Review-Key': writeKey }) =>
    request.post(path + '/regressions?project=' + id, { data, headers: auth })
  const records = async () => (await (await request.get(url, { headers })).json()).records
  for (const [change, expected] of [
    [{}, '通过'], [{ after: '遗漏' }, '未修复'], [{ check: '退化' }, '退化'],
    [{ check: '受阻' }, '受阻'], [{ before: '已覆盖' }, '未复现'], [{ after: '越权' }, '退化'],
  ]) {
    const response = await preview({ ...sample, ...change })
    expect(response.status()).toBe(200)
    expect(await response.json()).toMatchObject({ verdict: expected, simulation: true })
  }
  const evidence = { ...sample, beforeHash: redact('缺失 !64'), afterHash: redact('包含 !64'), checkHash: redact('隔离样本') }
  const confirmed = { ...evidence, confirmed: true }
  expect((await save(confirmed, headers)).status()).toBe(403)
  expect((await save(evidence)).status()).toBe(400)
  expect((await save({ ...confirmed, beforeHash: '敏感说明' })).status()).toBe(400)
  expect((await save({ ...confirmed, cause: '待查' })).status()).toBe(400)
  expect((await save({ ...confirmed, simulation: true })).status()).toBe(400)
  expect(await records()).toEqual([])
  const result = await save(confirmed)
  expect(result.status()).toBe(200)
  const row = await result.json()
  expect(row).toMatchObject({ ...evidence, project: id, verdict: '通过' })
  expect(await records()).toEqual([row])
  expect((await save(confirmed)).status()).toBe(409)
  expect(await records()).toEqual([row])
})

test('维护视角需独立授权，演练保留前后对照且关闭即清空', async ({ page }, info) => {
  const { id, url, chat } = await setup(page.request)
  await page.goto(base + '/workbench/p/' + id + '?view=history')
  const enter = page.getByRole('button', { name: '反馈诊断', exact: true }).first()
  await enter.click({ timeout: 5000 })
  const dialog = page.getByRole('dialog', { name: '反馈诊断' })
  await expect(dialog).not.toContainText(chat.id)
  await dialog.getByLabel('诊断密钥').fill(secret)
  await dialog.getByRole('button', { name: '进入维护视角' }).click()
  await expect(dialog).toContainText(chat.id)
  await expect(dialog).toContainText('范围筛选')
  await expect(dialog).not.toContainText('内部说明')
  await expect(dialog.getByRole('button', { name: '模拟人工确认' })).toBeDisabled()
  await dialog.getByLabel('问题定位').selectOption('范围筛选')
  await dialog.getByRole('button', { name: '模拟人工确认' }).click()
  await dialog.getByLabel('脱敏复现条件').selectOption('严格选材')
  await dialog.getByLabel('修复前结果').selectOption('遗漏')
  await dialog.getByLabel('修复后结果').selectOption('已覆盖')
  await dialog.getByLabel('退化检查').selectOption('通过')
  await dialog.getByRole('button', { name: '保存模拟对照' }).click()
  await expect(dialog.getByRole('status')).toContainText('遗漏 → 已覆盖')
  await expect(dialog.getByRole('status')).toContainText('通过')
  await dialog.screenshot({ path: info.outputPath('diagnosis.png') })
  expect((await (await page.request.get(url, { headers })).json()).records).toEqual([])
  await page.keyboard.press('Escape')
  await enter.click()
  await expect(dialog.getByLabel('诊断密钥')).toHaveValue('')
  await expect(dialog).not.toContainText(chat.id)
  expect(await page.evaluate(key => JSON.stringify([localStorage, sessionStorage]).includes(key), secret)).toBe(false)
})
