import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'

async function post(api, url, data) {
  const response = await api.post(url, { data })
  expect(response.status(), url).toBe(200)
  return response.json()
}

const register = api => post(api, '/api/accounts', { account: 'accept-' + randomUUID(), password: 'synthetic-only' })
const button = (page, name) => page.getByRole('button', { name, exact: true })

test('V1.1 从简报回到受限问答，核对原文，确认共享后撤回来源与旧引用', async ({ page, request: stranger }, info) => {
  const api = page.request
  await register(api)
  await register(stranger)
  const { id } = await post(api, '/api/projects', { name: '支付核对' })
  const root = '/api/projects/' + id
  const view = '/workbench/p/' + id
  const other = await post(api, '/api/projects', { name: '相邻项目' })
  const filename = '支付规则.md'
  await post(api, '/api/projects/' + other.id + '/documents', { filename, text: '支付失败重试 88 次。' })
  const source = await post(api, root + '/documents', { filename, text: '支付失败后最多重试 3 次。' })
  await post(api, root + '/documents', { filename: '退款.md', text: '沙箱退款最多重试 7 次。' })
  const delivery = '/api/projects/' + (await post(api, '/api/projects', { name: '交付核对' })).id
  const repo = 'delivery/accept-' + randomUUID().replaceAll('-', '')
  await post(api, delivery + '/repository', { repository: repo })
  await post(api, delivery + '/connection', { token: 'full-' + repo })
  expect((await api.post('http://127.0.0.1:18173/delivery-stage', { params: { repo, stage: 'passed' } })).ok()).toBe(true)
  const task = await post(api, delivery + '/tasks', { issue: 17, mr: 8, environment: 'production' })
  await page.goto('/workbench/')
  await button(page, '近七天').click()
  await button(page, '查看摘要').click()
  await button(page, '查看完整报告').click()
  const report = page.getByRole('dialog', { name: '完整报告' })
  await expect(report).toContainText('报告 v1')
  await button(report, '返回摘要').click()
  const taskUrl = delivery + '/tasks/' + task.id
  expect((await (await api.get(taskUrl)).json()).read).toBe(false)
  await page.goto(view)
  await button(page, '近七天').click()
  await page.getByRole('button', { name: /近期资料/ }).click()
  await expect(page.getByRole('heading', { name: '近期资料 · 近七天' })).toBeVisible()
  const references = [{ document: source.id, version: 1 }]
  const ask = (question, mode) => post(api, root + '/questions/selected', { question, scope: { mode, references } })
  const question = '支付失败后最多重试几次？'
  const chat = await ask(question, 'strict')
  expect(chat.citations).toHaveLength(1)
  expect(JSON.stringify(chat)).not.toMatch(/88 次|7 次|退款.md/)
  const { href } = chat.citations[0]
  expect((await stranger.get(href)).status()).toBe(404)
  expect((await api.get(href)).status()).toBe(200)
  await page.goto(view + '?view=history')
  await button(page.getByRole('region', { name: '项目问答历史' }), question).click()
  const result = page.getByRole('article', { name: '当前会话' }).first()
  await result.getByRole('button', { name: /支付规则.md · v1/ }).click()
  const original = page.getByRole('dialog', { name: '原文及批准记录' })
  await expect(original.getByRole('blockquote')).toContainText('最多重试 3 次')
  await original.screenshot({ path: info.outputPath('original.png') })
  await page.keyboard.press('Escape')
  const next = await ask('沙箱退款最多重试几次？', 'prefer')
  expect(next.answer).toContain('7 次')
  expect(JSON.stringify(next)).not.toContain('88 次')
  const path = root + '/conversations/' + chat.id + '/knowledge'
  const draft = await (await api.get(path + '?citation=' + href.split('/').pop())).json()
  expect(draft.conclusion).toContain('3 次')
  expect((await api.post(path, { data: draft })).status()).toBe(400)
  const published = await post(api, path, { ...draft, confirmed: true })
  const link = root + '/documents/' + published.id + '/versions/1'
  expect((await api.get(link)).status()).toBe(200)
  expect((await stranger.get(link)).status()).toBe(404)
  expect((await api.delete(root + '/documents/' + source.id, { headers: { 'X-Confirm-Version': '1' } })).status()).toBe(204)
  expect((await (await api.get(taskUrl)).json()).read).toBe(false)
  for (const url of [href, link]) expect((await api.get(url)).status()).toBe(404)
})

test('V1.1 窄屏助手逐轮记录可见反馈、首个事实与完整回答，刷新后返回原页', async ({ page }, info) => {
  test.setTimeout(60000)

  await register(page.request)
  const text = '支付回调最多重试 3 次。订单更新时间为支付成功后 2 分钟。'
  const uploaded = await page.request.post('/api/manuals', { multipart: { file: {
    name: '时延手册.md', mimeType: 'text/markdown', buffer: Buffer.from(text),
  } } })
  expect(uploaded.status()).toBe(201)
  const { id } = await uploaded.json()
  await expect.poll(async () => (await (await page.request.get('/api/manuals/' + id)).json())
    .latestAvailableVersion?.number, { timeout: 12000 }).toBe(1)
  const samples = []
  for (let i = 0; i < 5; i++) {
    // A fresh tab has no previously restored assistant turn.
    const tab = await page.context().newPage()
    await tab.setViewportSize({ width: 390, height: 844 })
    const panel = tab.getByRole('region', { name: '个人手册助手' })
    const start = performance.now()
    await tab.goto('/workbench/?view=library')
    await button(tab, '打开助手').waitFor()
    const shell = performance.now() - start
    await button(tab, '打开助手').click()
    await panel.getByLabel(/时延手册/).check()
    await panel.getByRole('textbox').fill('支付回调最多重试多少次？订单更新时间？第' + i + '轮')
    const send = button(panel, '发送问题')
    // Observe the user's click and subsequent DOM updates on the same browser clock.
    await send.evaluate(el => {
      el.addEventListener('click', () => {
        const t = performance.now()
        const root = el.closest('[aria-label="个人手册助手"]')
        const count = root.querySelectorAll('article').length
        const sample = {}
        window.turnSample = sample
        const observer = new MutationObserver(() => {
          const articles = root.querySelectorAll('article')
          if (articles.length <= count) return
          const last = articles[articles.length - 1]
          const now = performance.now() - t
          if (last.innerText.includes('正在查找手册')) sample.accepted ??= now
          if (last.innerText.includes('最多重试 3 次')) sample.first ??= now
          if (last.innerText.includes('订单更新时间为支付成功后 2 分钟。')) sample.second ??= now
          if (sample.second != null && !last.querySelector('[role="status"]')) {
            sample.complete = now
            observer.disconnect()
          }
        })
        observer.observe(root, { childList: true, subtree: true, characterData: true })
      }, { once: true })
    })
    await send.click()
    await expect(panel.getByRole('article').last()).toContainText('订单更新时间为支付成功后 2 分钟。')
    await expect(panel.getByRole('textbox')).toBeEnabled()
    const sample = await tab.evaluate(() => window.turnSample)
    expect(sample.accepted).toBeLessThanOrEqual(sample.first)
    expect(sample.first).toBeLessThanOrEqual(sample.second)
    expect(sample.second).toBeLessThanOrEqual(sample.complete)
    const output = '最多重试 3 次订单更新时间为支付成功后 2 分钟。'
    samples.push({ shell, ...sample, visibleCharsPerSecond: output.length * 1000 / sample.complete })
    if (i === 4) {
      await tab.reload()
      await expect(panel.getByRole('article').last()).toContainText('最多重试 3 次')
      await tab.screenshot({ path: info.outputPath('narrow.png') })
    }
    await button(tab, '返回原页').click({ timeout: 5000 })
    await expect(button(tab, '打开助手')).toBeFocused()
    await tab.close()
  }
  writeFileSync(info.outputPath('timings.json'), JSON.stringify(samples))
})
