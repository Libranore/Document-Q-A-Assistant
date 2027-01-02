import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'

const jobs = '/api/workbench/jobs'
const documents = jobs + '/documents'

async function json(response) {
  expect(response.ok(), await response.text()).toBeTruthy()
  return response.json()
}
const get = (api, path) => api.get(path).then(json)
const post = (api, path, data) => api.post(path, { data }).then(json)
const register = api => post(api, '/api/accounts', { account: 'control-' + randomUUID(), password: 'synthetic-only' })

async function upload(api, name, text) {
  const manual = await api.post('/api/manuals', {
    multipart: { file: { name, mimeType: 'text/markdown', buffer: Buffer.from(text) } },
  }).then(json)
  const version = manual.versions[0].number
  await expect.poll(async () => (await get(api, '/api/manuals/' + manual.id)).versions[0].status,
    { timeout: 10000 }).toMatch(/READY|EMPTY/)
  return { manual: manual.id, version }
}

test('只有本人能按当前版本取消排队批次，重复命令不覆盖新批次', async ({ page, request }) => {
  const api = page.request
  await register(api)
  await register(request)
  const item = await upload(api, '交付.md', '周末值班')
  const { jobId } = await post(api, documents, [item])
  const [queued] = await get(api, jobs)
  expect(queued).toMatchObject({ id: jobId, state: 'queued', canCancel: true, canRetry: false })
  const path = jobs + '/' + jobId
  const command = (client, version) => client.post(path + '/cancel', { data: { version } })
  expect((await command(request, queued.version)).status()).toBe(404)
  expect((await command(api, queued.version + 1)).status()).toBe(409)
  expect((await api.post(path + '/cancel')).status()).toBe(428)
  const attempts = await Promise.all([command(api, queued.version), command(api, queued.version)])
  expect(attempts.map(r => r.status()).sort()).toEqual([200, 409])
  const [cancelled] = await get(api, documents)
  expect(cancelled).toMatchObject({ id: jobId, state: 'cancelled', canCancel: false, canRetry: false,
    items: [{ state: 'cancelled' }] })
  expect((await api.post(path + '/retry', { data: { version: cancelled.version } })).status()).toBe(409)
  const replacement = await post(api, documents, [item])
  expect(replacement.jobId).not.toBe(jobId)
  expect((await command(api, queued.version)).status()).toBe(409)
  expect((await get(api, jobs))[0]).toMatchObject({ id: replacement.jobId, state: 'queued' })
})

test('手册与任务中心均可取消，界面和业务状态保持一致', async ({ page }, info) => {
  const api = page.request
  await register(api)
  const item = await upload(api, '审批.md', '发布需审批')
  const { jobId } = await post(api, documents, [item])
  await page.goto('/workbench/?view=library')
  const source = page.getByRole('region', { name: '批量处理手册进度' })
  const cancel = target => target.getByRole('button', { name: '取消批次' })
  await expect(cancel(source)).toBeVisible()
  await cancel(source).click()
  await expect(source).toContainText('已取消')
  expect((await get(api, jobs)).find(j => j.id === jobId).state).toBe('cancelled')
  const second = await post(api, documents, [item])
  await page.getByRole('button', { name: '任务中心', exact: true }).click()
  const row = page.getByRole('article').filter({ hasText: second.jobId.slice(0, 8) })
  await expect(cancel(row)).toBeVisible()
  await page.setViewportSize({ width: 390, height: 800 })
  await row.screenshot({ path: info.outputPath('control.png') })
  await cancel(row).click()
  await expect(row).toContainText('已取消')
  await expect(cancel(row)).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(source.getByRole('heading')).toContainText('已取消')
  expect((await get(api, documents)).filter(j => j.state === 'cancelled')).toHaveLength(2)
})
