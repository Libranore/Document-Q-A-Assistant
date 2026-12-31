import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'

const center = '/api/workbench/jobs'
const briefs = '/api/workbench/briefs'

async function json(response) {
  expect(response.ok(), await response.text()).toBeTruthy()
  return response.json()
}
const post = (api, path, data) => api.post(path, { data }).then(json)
const jobs = api => api.get(center).then(json)

async function setup(api) {
  const account = 'jobs-' + randomUUID().slice(0, 8)
  await post(api, '/api/accounts', { account, password: 'synthetic-only' })
  const { id } = await post(api, '/api/projects', { name: '排班组' })
  const root = '/api/projects/' + id
  await post(api, root + '/documents', { filename: '排班.md', text: '值班安排在周六。' })
  return { account, project: id, root }
}

async function brief(api, project) {
  const window = 'today'
  const { factsRevision, accessRevision } = await json(await api.get('/api/workbench/activity', { params: { project, window } }))
  return post(api, briefs + '/refresh', { project, window, factsRevision, accessRevision, topic: 'changes' })
}

test('只读任务中心复用本人原问答和简报，无重复领取或诊断信息', async ({ request }) => {
  const { project, root } = await setup(request)
  const chat = await post(request, root + '/questions', { question: '值班安排写了什么？' })
  const analysis = await brief(request, project)
  const before = await jobs(request)
  expect(before).toHaveLength(2)
  expect(before).toContainEqual(expect.objectContaining({
    id: chat.id, source: 'inquiry', state: 'success', project, title: chat.question,
    completed: chat.run.completed, canCancel: false, canRetry: false, canResume: false,
  }))
  expect(before).toContainEqual(expect.objectContaining({
    id: analysis.jobId, source: 'brief', state: 'queued', project, topic: 'changes', window: 'today', canCancel: true,
  }))
  expect(JSON.stringify(before)).not.toMatch(/trace|lease|calls|周六|percent|revision/i)
  expect(await jobs(request)).toEqual(before)
  const after = await json(await request.get(root + '/conversations/' + chat.id))
  expect(after.run.calls).toBe(chat.run.calls)
  expect(after.answer).toContain('周六')
})

test('简报取消与重试沿用原作业，一次重试只生成一个新目标，旧标识和失效范围不能再操作', async ({ request, page }) => {
  const { project, root } = await setup(request)
  const { jobId } = await brief(request, project)
  const path = center + '/' + jobId
  await setup(page.request)
  expect(await jobs(page.request)).toEqual([])
  expect((await page.request.post(path + '/cancel')).status()).toBe(404)
  expect((await request.get(center, { headers: { 'X-Session-Generation': 'old' } })).status()).toBe(409)
  await post(request, path + '/cancel')
  expect(await json(await request.get(briefs + '/' + jobId))).toMatchObject({ state: 'cancelled' })
  expect(await jobs(request)).toMatchObject([{ id: jobId, state: 'cancelled', canRetry: true }])
  const results = await Promise.all([request.post(path + '/retry'), request.post(path + '/retry')])
  expect(results.filter(response => response.ok())).toHaveLength(1)
  const { id } = await json(results.find(response => response.ok()))
  expect(id).not.toBe(jobId)
  expect(await jobs(request)).toMatchObject([{ id, state: 'queued' }])
  expect((await request.post(path + '/retry')).ok()).toBeFalsy()
  await post(request, root + '/documents', { filename: '轮岗.md', text: '值班安排改为周五。' })
  expect(await jobs(request)).toEqual([])
  expect((await request.post(center + '/' + id + '/cancel')).status()).toBe(404)
})

test('任务中心只读打开原问答，不补发；成员移除后中心与结果入口同时撤销', async ({ page, request }, info) => {
  const api = page.request
  const owner = await setup(request)
  const user = await setup(api)
  await post(request, owner.root + '/members', { account: user.account })
  await post(api, owner.root + '/accept', {})
  const question = '轮班表上值班安排写了什么？'
  const chat = await post(api, owner.root + '/questions', { question })
  const creations = []
  page.on('request', r => {
    if (r.method() === 'POST' && new URL(r.url()).pathname.endsWith('/questions')) creations.push(r.url())
  })
  await page.goto('/workbench/?view=library')
  const button = page.getByRole('button', { name: '任务中心', exact: true })
  await expect(button).toBeVisible()
  await button.click()
  const dialog = page.getByRole('dialog', { name: '任务中心' })
  const row = dialog.getByRole('article').filter({ hasText: question })
  await expect(row).toContainText('成功')
  await dialog.screenshot({ path: info.outputPath('jobs.png') })
  await row.getByRole('button', { name: '打开会话' }).click()
  await expect(page).toHaveURL(new RegExp('turn=' + chat.id))
  await expect(page.getByRole('article', { name: '当前会话' }).first()).toContainText('周六')
  await button.click()
  await expect(row).toBeVisible()
  expect((await request.delete(owner.root + '/members/' + user.account)).ok()).toBe(true)
  await expect(page.locator('body')).not.toContainText(question, { timeout: 8000 })
  expect((await jobs(api)).some(job => job.id === chat.id)).toBe(false)
  expect(creations).toEqual([])
})


test('任务中心取消和原会话重试使用同一租约与同一后继轮次', async ({ request: api, page }) => {
  test.setTimeout(50000)
  await post(api, '/api/accounts', { account: 'jobs-' + randomUUID(), password: 'synthetic-only' })
  const root = '/api/projects/' + (await post(api, '/api/projects', { name: '调查进度' })).id
  const guest = await setup(page.request)
  await post(api, root + '/repository', { repository: 'team/collab' })
  await post(api, root + '/connection', { token: 'full-' + randomUUID().slice(0,8) })
  await post(api, root + '/members', { account: guest.account })
  await post(page.request, root + '/accept', {})
  const question = '财务核对暗号写了什么？' + randomUUID().slice(0, 8)
  const hold = 'http://127.0.0.1:18082/hold-history'
  await api.put(hold, { data: { question } })
  try {
    const chat = await post(api, root + '/questions?background=true', { question, scope: { branch: 'main' } })
    const source = root + '/conversations/' + chat.id
    const command = center + '/' + chat.id
    await expect.poll(async () => (await json(await api.get(source))).run, { timeout: 15000 }).toMatchObject({ calls: 1 })
    expect((await jobs(api)).find(j => j.id === chat.id)).toMatchObject({ state: 'running', canCancel: true })
    expect((await page.request.post(command + '/cancel')).status()).toBe(404)
    await post(api, command + '/cancel')
    expect((await json(await api.get(source))).run.status).toBe('stopped')
    expect((await jobs(api)).find(j => j.id === chat.id)).toMatchObject({ state: 'cancelled', canRetry: true })
    await api.delete(hold, { data: { question } })
    const next = await post(api, command + '/retry', {})
    expect((await post(api, source + '/retry', {})).id).toBe(next.id)
    expect((await jobs(api)).filter(j => j.title === question)).toHaveLength(2)
  } finally { await api.delete(hold, { data: { question } }) }
})
