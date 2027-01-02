import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'

async function post(api, path, data) {
  const response = await api.post(path, { data })
  expect(response.status(), await response.text()).toBe(200)
  return response.json()
}

const register = api => post(api, '/api/accounts', { account: 'chat-' + randomUUID(), password: 'synthetic-only' })
async function upload(api, id, text, expected = id ? 2 : 1) {
  const path = '/api/manuals' + (id ? '/' + id + '/versions' : '')
  const created = await api.post(path, { multipart: { file: {
    name: '会话支付说明.md', mimeType: 'text/markdown', buffer: Buffer.from(text),
  } } })
  expect(created.status()).toBe(201)
  const manual = await created.json()
  await expect.poll(async () => (await (await api.get('/api/manuals/' + manual.id)).json())
    .latestAvailableVersion?.number, { timeout: 12000 }).toBe(expected)
  return manual.id
}

test('手册并排、跨页、独立页及窄屏返回，刷新只恢复同一轮已发送问题', async ({ page }, info) => {
  await register(page.request)
  await upload(page.request, null, '支付回调最多重试 3 次。')
  let requests = 0
  page.on('request', r => { if (r.url().endsWith('/api/questions')) requests++ })
  await page.goto('/workbench/?view=library')
  const button = name => page.getByRole('button', { name, exact: true })
  await button('版本记录').click()
  await button('查看 V1 原文').click()
  const dialog = page.getByRole('dialog')
  const opener = dialog.getByRole('button', { name: '打开助手' })
  await opener.focus()
  await page.keyboard.press('Enter')
  const panel = page.getByRole('region', { name: '个人手册助手' })
  const draft = panel.getByRole('textbox')
  await expect(draft).toBeFocused()
  await expect(panel.getByRole('checkbox', { name: /会话支付/ })).toBeChecked()
  await draft.fill('尚未发送的文字')
  await draft.press('Escape')
  await expect(opener).toBeFocused()
  await opener.click()
  await expect(draft).toHaveValue('尚未发送的文字')
  const slider = panel.getByRole('slider')
  const width = (await panel.boundingBox()).width
  await slider.press('ArrowRight')
  await expect.poll(async () => (await panel.boundingBox()).width).toBeGreaterThan(width)
  await page.screenshot({ path: info.outputPath('reading.png') })
  await button('独立会话').click()
  await expect(draft).toHaveValue('尚未发送的文字')
  await button('返回原页').click()
  await button('收起助手').click()
  await expect(opener).toBeFocused()
  await page.keyboard.press('Escape')
  await button('工作概览').click()
  await button('打开助手').click()
  await expect(draft).toHaveValue('尚未发送的文字')
  await expect(panel.getByRole('checkbox', { name: /会话支付/ })).toBeChecked()
  await draft.fill('支付回调最多重试多少次？')
  await button('发送问题').click()
  await button('独立会话').click()
  await expect(panel.getByText('最多重试 3 次', { exact: true })).toBeVisible()
  await draft.fill('私有草稿')
  expect(await page.evaluate(() => JSON.stringify([location.href, localStorage, sessionStorage]))).not.toMatch(/私有草稿|支付回调|会话支付/)
  await page.reload()
  await expect(panel.getByText('最多重试 3 次', { exact: true })).toBeVisible()
  await expect(draft).toHaveValue('')
  expect(requests).toBe(1)
  await page.setViewportSize({ width: 390, height: 844 })
  await draft.fill('退出后清空')
  await page.screenshot({ path: info.outputPath('mobile.png') })
  await button('返回原页').click()
  await expect(button('打开助手')).toBeFocused()
  await button('退出登录').click()
  await expect(panel).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('assistant-turn'))).toBeNull()
})

test('已接收的会话在模型返回前刷新，按原轮次轮询且不补发', async ({ page }) => {
  await register(page.request)
  await upload(page.request, null, '支付回调最多重试 3 次。')
  await page.goto('/workbench/?view=library')
  await page.getByRole('button', { name: '打开助手' }).click()
  const panel = page.getByRole('region', { name: '个人手册助手' })
  await panel.getByLabel(/会话支付/).check()
  const question = '支付回调最多重试多少次？' + randomUUID()
  const hold = 'http://127.0.0.1:18082/hold-history'
  await panel.getByRole('textbox').fill(question)
  await page.request.put(hold, { data: { question } })
  const requests = []
  page.on('request', r => { if (r.url().endsWith('/api/questions')) requests.push(r) })
  try {
    await panel.getByRole('button', { name: '发送问题' }).click()
    await expect(panel.getByText('最多重试 3 次', { exact: true })).toBeVisible()
    await page.reload()
    await expect(panel.getByRole('status')).toContainText('正在查找手册')
    await expect(panel.getByRole('textbox')).toBeDisabled()
  } finally {
    await page.request.delete(hold, { data: { question } })
  }
  await expect(panel.getByRole('textbox')).toBeEnabled({ timeout: 10000 })
  await expect(panel.getByRole('article')).toHaveCount(1)
  expect(requests).toHaveLength(1)
})

test('完整报告并排阅读再返回摘要，保持草稿且不代记阅读', async ({ page }) => {
  test.setTimeout(60000)
  const api = page.request
  await register(api)
  const { id } = await post(api, '/api/projects', { name: '助手报告' })
  const root = '/api/projects/' + id
  const repo = 'delivery/assistant-' + randomUUID().replaceAll('-', '')
  await post(api, root + '/repository', { repository: repo })
  await post(api, root + '/connection', { token: 'full-' + repo })
  expect((await api.post('http://127.0.0.1:18173/delivery-stage', { params: { repo, stage: 'passed' } })).ok()).toBeTruthy()
  const task = await post(api, root + '/tasks', { issue: 17, mr: 8, environment: 'production' })
  await page.goto('/workbench/')
  await page.getByRole('button', { name: '查看摘要' }).click()
  const trigger = page.getByRole('button', { name: '查看完整报告' })
  await trigger.click()
  const report = page.getByRole('dialog', { name: '完整报告' })
  await expect(report).toContainText('报告 v1')
  await report.getByRole('button', { name: '打开助手' }).click()
  const editor = page.getByLabel('向助手提问')
  await editor.fill('报告未加入范围')
  await report.getByRole('button', { name: '独立会话' }).click()
  await report.getByRole('button', { name: '返回原页' }).click()
  await expect(editor).toHaveValue('报告未加入范围')
  await report.getByRole('button', { name: '收起助手' }).click()
  await report.getByRole('button', { name: '返回摘要' }).click()
  await expect(trigger).toBeFocused()
  expect(await (await api.get(root + '/tasks/' + task.id)).json()).toMatchObject({ read: false })
})

test('同代隐藏再核验后恢复内存草稿，版本变动阻止发送', async ({ page }) => {
  await register(page.request)
  const manual = await upload(page.request, null, '支付回调最多重试 3 次。')
  await page.goto('/workbench/?view=library')
  const button = name => page.getByRole('button', { name, exact: true })
  await button('版本记录').click()
  await button('查看 V1 原文').click()
  await button('打开助手').click()
  const draft = page.getByLabel('向助手提问')
  await draft.fill('仅针对首版')
  await button('收起助手').click()
  await page.keyboard.press('Escape')
  await upload(page.request, manual, '支付回调最多重试 4 次。')
  await button('打开助手').click()
  await expect(page.getByRole('checkbox', { name: /V2/ })).toBeVisible()
  await expect(button('发送问题')).toBeDisabled()
  const visibility = value => page.evaluate(state => {
    Object.defineProperty(document, 'visibilityState', { value: state, configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
  }, value)
  await visibility('hidden')
  await expect(draft).toHaveCount(0)
  await visibility('visible')
  await expect(draft).toHaveValue('仅针对首版')
  await expect(button('发送问题')).toBeDisabled()
})

test('列表复核 V3 后发布 V4，旧请求不创建轮次、不调用模型并保留草稿', async ({ page }, info) => {
  test.setTimeout(60000)
  const api = page.request
  await register(api)
  const manual = await upload(api, null, '支付回调最多重试 1 次。')
  await upload(api, manual, '支付回调最多重试 2 次。')
  await upload(api, manual, '支付回调最多重试 3 次。', 3)
  await page.goto('/workbench/?view=library')
  await page.getByRole('button', { name: '打开助手' }).click()
  const panel = page.getByRole('region', { name: '个人手册助手' })
  await expect(page.getByText('默认提问 V3', { exact: true })).toBeVisible()
  await panel.getByLabel(/会话支付.*V3/).check()
  const question = '支付回调最多重试多少次？' + randomUUID()
  const draft = panel.getByRole('textbox')
  await draft.fill(question)
  const counter = 'http://127.0.0.1:18082/manual-call-count'
  const data = { question }
  await api.put(counter, { data })
  let release
  const paused = new Promise(resolve => { release = resolve })
  let arrived
  const captured = new Promise(resolve => { arrived = resolve })
  await page.route('**/api/questions', async route => {
    arrived(route.request())
    await paused
    await route.continue()
  })
  try {
    await panel.getByRole('button', { name: '发送问题' }).click()
    const submitted = await captured
    await upload(api, manual, '支付回调最多重试 4 次。', 4)
    release()
    const response = await submitted.response()
    expect(response.status()).toBe(409)
    expect(submitted.postDataJSON().versions).toEqual({ [manual]: 3 })
    await expect(panel.getByText(/请重新选择/)).toBeVisible()
    await expect(panel.getByLabel(/会话支付.*V4/)).toBeVisible()
    await expect(page.getByText('默认提问 V4', { exact: true })).toBeVisible()
    await expect(draft).toHaveValue(question)
    await expect(panel.getByRole('button', { name: '发送问题' })).toBeDisabled()
    expect(await (await api.get('/api/conversations')).json()).toEqual([])
    await page.screenshot({ path: info.outputPath('stale-manual.png') })
    expect(await (await api.post(counter, { data })).json()).toEqual({ calls: 0 })
  } finally {
    release()
    await api.delete(counter, { data })
  }
})
