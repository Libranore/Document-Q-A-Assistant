import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'

import { readFileSync } from 'node:fs'
import { localQueue } from './brief-rocketmq.mjs'
import { startApp, stop } from './runtime-app.mjs'

const jobs = '/api/workbench/jobs'
const documents = jobs + '/documents'

async function json(response) {
  expect(response.ok(), await response.text()).toBeTruthy()
  return response.json()
}
const get = (api, path) => api.get(path).then(json)
const post = (api, path, data) => api.post(path, { data }).then(json)
const register = api => post(api, '/api/accounts', { account: 'batch-' + randomUUID(), password: 'synthetic-only' })

async function upload(api, name, text, id) {
  const path = '/api/manuals' + (id ? '/' + id + '/versions' : '')
  const manual = await api.post(path, {
    multipart: { file: { name, mimeType: 'text/markdown', buffer: Buffer.from(text) } },
  }).then(json)
  const version = manual.versions[0].number
  await expect.poll(async () => (await get(api, '/api/manuals/' + manual.id)).versions[0].status,
    { timeout: 10000 }).toMatch(/READY|EMPTY/)
  return { manual: manual.id, version }
}

test('队列离线时申请持久排队，重复点击复用同一任务，不能处理他人或过期版本', async ({ page, request }) => {
  const api = page.request
  await register(api)
  await register(request)
  const item = await upload(api, '值班手册.md', '请先检查告警')
  const data = [item]
  expect((await request.post(documents, { data })).status()).toBe(404)
  expect((await api.post(documents, { data: [] })).status()).toBe(400)
  const results = await Promise.all([post(api, documents, data), post(api, documents, data)])
  expect(results[0].jobId).toBeTruthy()
  expect(results[1]).toEqual(results[0])
  const before = await get(api, jobs)
  expect(before).toMatchObject([{ id: results[0].jobId, state: 'queued', source: 'documents',
    items: [{ name: '值班手册.md', version: 1, state: 'queued' }] }])
  expect(await get(api, documents)).toEqual(before)
  expect(await get(request, jobs)).toEqual([])
  await upload(api, '值班表.md', '周五轮值', item.manual)
  expect((await api.post(documents, { data })).status()).toBe(409)
})

test('在业务页发起手册批次和仓库同步，断网重连后在任务中心按类型找回同一批次', async ({ page }, info) => {
  test.setTimeout(50000)
  const api = page.request
  await register(api)
  await upload(api, '巡检.md', '应急联系人')
  const { id } = await post(api, '/api/projects', { name: '浏览器入口' })
  await post(api, '/api/gitlab/token', { token: 'pat-25009' })
  await post(api, '/api/projects/' + id + '/repositories', { repositoryIds: [21] })
  await page.goto('/workbench/?view=library')
  await expect(page.getByRole('checkbox', { name: '选择 巡检.md V1' })).toBeVisible()
  await page.getByRole('checkbox', { name: '选择 巡检.md V1' }).check()
  const start = async (label, path) => {
    const submitted = page.waitForResponse(r => r.url().endsWith(path) && r.request().method() === 'POST')
    await page.getByRole('button', { name: label }).click()
    const { jobId } = await (await submitted).json()
    await expect(page.getByText(jobId.slice(0, 8), { exact: false })).toBeVisible()
    return jobId
  }
  const doc = await start('批量处理', documents)
  const project = '/workbench/p/' + id
  await page.goto(project)
  await page.getByRole('button', { name: '仓库与同步' }).click()
  const sync = await start('后台同步', '/repository-coverage/background')
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '任务中心', exact: true }).click()
  await expect(page.getByRole('article').filter({ hasText: sync.slice(0, 8) })).toBeVisible()
  await page.context().setOffline(true)
  await page.getByRole('dialog').getByRole('button', { name: '刷新', exact: true }).click()
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('任务暂不可用')
  await page.context().setOffline(false)
  await page.reload()
  await page.getByRole('button', { name: '任务中心', exact: true }).click()
  const center = page.getByRole('dialog', { name: '任务中心' })
  for (const [kind, jobId, name] of [['sync', sync, 'team/pay'], ['documents', doc, '巡检.md']]) {
    await center.getByLabel('任务类型').selectOption(kind)
    const row = center.getByRole('article').filter({ hasText: jobId.slice(0, 8) })
    await expect(row).toContainText(name)
    await expect(row).toContainText('排队中')
  }
  await page.setViewportSize({ width: 390, height: 800 })
  await center.screenshot({ path: info.outputPath('batch-center.png') })
  expect((await get(api, jobs)).filter(j => ['documents', 'sync'].includes(j.source))).toHaveLength(2)
})

const server = 'http://127.0.0.1:23480'
const ready = api => expect.poll(async () => (await api.get(server + '/projects.html').catch(() => null))?.status(),
  { timeout: 35000 }).toBe(200)

async function withQueue(info, run) {
  test.skip(!process.env.BRIEF_ROCKETMQ_HOME, '需要本地 RocketMQ')
  test.setTimeout(150000)
  const { namesrv, broker } = localQueue(23483)
  const start = enabled => startApp(23480, 18174, {
    DELIVERY_JDBC_URL: 'jdbc:h2:file:' + info.outputPath('batch').replaceAll('\\', '/') + ';MODE=PostgreSQL;WRITE_DELAY=0',
    DELIVERY_DB_USER: '', DELIVERY_DB_PASSWORD: '', DELIVERY_SYNC_PERIOD_MS: '600000',
    BRIEF_NAMESRV: enabled ? namesrv : '', BRIEF_TOPIC: 'BriefTest', BRIEF_GROUP: 'BriefTestConsumer',
    JAVA_TOOL_OPTIONS: '"-Duser.home=' + info.outputDir + '" -XX:ActiveProcessorCount=2 -XX:TieredStopAtLevel=1',
    LOGGING_FILE_NAME: info.outputPath('app.log'),
  })
  let app = start(false)
  let queue
  try {
    await run(async () => {
      await stop(app)
      if (!queue) {
        queue = broker(info)
        await expect.poll(() => readFileSync(info.outputPath('broker.log'), 'utf8'),
          { timeout: 25000 }).toContain('RocketMQ ready')
      }
      app = start(true)
    })
  } finally {
    await stop(app)
    if (queue) await stop(queue)
  }
}

test.describe('持久化批次', () => {
  test.use({ baseURL: server })

  test('后台同步在离页后保留单仓失败和成功时点，失权时隐藏分项，改绑后不再沿用', async ({ page }, info) => {
    const api = page.request
    await withQueue(info, async restart => {
      await ready(api)
      await restart()
      await ready(api)
      await register(api)
      const { id } = await post(api, '/api/projects', { name: '同步核对' })
      const root = '/api/projects/' + id
      const coverage = root + '/repository-coverage'
      const start = coverage + '/background'
      await post(api, '/api/gitlab/token', { token: 'pat-25009' })
      await post(api, root + '/repositories', { repositoryIds: [21, 31] })
      await post(api, root + '/sync', {})
      const before = await get(api, coverage)
      const data = { instance: before.instance, revision: before.revision, repositoryIds: [21, 31] }
      const source = 'http://127.0.0.1:18173/source-state?user=25009&repo=21&mode='
      const last = before.repositories.find(r => r.id === '21').lastSuccess
      expect(last).toBeTruthy()
      await api.post(source + 'fail')
      try {
        const { jobId } = await post(api, start, data)
        expect(jobId).toBeTruthy()
        await expect.poll(async () => (await get(api, jobs)).find(j => j.id === jobId)?.state,
          { timeout: 40000 }).toBe('partial')
        const [batch] = (await get(api, coverage)).batches
        expect(batch).toEqual((await get(api, jobs)).find(j => j.id === jobId))
        expect(batch).toMatchObject({ source: 'sync', project: id, items: [
          { name: 'team/pay', state: 'failed', lastSuccess: last, step: expect.stringContaining('读取') },
          { name: 'team/frontend', state: 'success', lastSuccess: expect.any(String) },
        ] })
        expect(JSON.stringify(batch)).not.toMatch(/token|lease|credential|revision|trace/i)
        await api.post(source + 'revoke')
        const reduced = await get(api, jobs)
        expect(JSON.stringify(reduced)).not.toContain('team/pay')
        expect(reduced.find(j => j.id === jobId).items).toHaveLength(1)
        expect((await api.post(start, { data })).status()).toBe(404)
        const retry = version => api.post(jobs + '/' + jobId + '/retry', { data: { version } })
        expect(batch.canRetry).toBe(true)
        expect(batch.items.map(i => i.retryable)).toEqual([true, false])
        expect((await retry(batch.version)).status()).toBe(409)
        await api.delete(source + 'revoke')
        const competing = await Promise.all([retry(batch.version), retry(batch.version)])
        expect(competing.map(r => r.status()).sort()).toEqual([200, 409])
        const queued = (await get(api, jobs)).find(j => j.id === jobId)
        expect(queued.items.map(i => i.state)).toEqual(['queued', 'success'])
        expect(queued.reason).toContain('第 1 次')
        const current = async () => (await get(api, jobs)).find(j => j.id === jobId)
        await expect.poll(async () => (await current()).state, { timeout: 15000 }).toBe('partial')
        expect((await retry(batch.version)).status()).toBe(409)
        await api.delete(source + 'fail')
        const second = await current()
        expect((await retry(second.version)).status()).toBe(200)
        await expect.poll(async () => (await current()).state, { timeout: 20000 }).toBe('success')
        const finished = await current()
        expect(finished.items[1]).toEqual(batch.items[1])
        expect(finished.canRetry).toBe(false)
        expect((await retry(finished.version)).status()).toBe(409)
        expect((await get(api, coverage)).batches).toEqual([finished])
        await api.delete('/api/gitlab')
        await post(api, '/api/gitlab/token', { token: 'pat-4802' })
        expect((await get(api, jobs)).find(j => j.id === jobId)).toBeUndefined()
        expect((await api.post(start, { data })).status()).toBe(409)
      } finally {
        await api.delete(source + 'fail')
        await api.delete(source + 'revoke')
      }
    })
  })

  test('重启并接通队列，空正文及过期版本分别说明失败，不影响成功项和默认版本', async ({ request }, info) => {
    await withQueue(info, async restart => {
      await ready(request)
      const user = { account: 'batch-' + randomUUID(), password: 'synthetic-only' }
      await post(request, '/api/accounts', user)
      const old = await upload(request, '初版.md', '回退时须重新核对')
      const items = await Promise.all([
        upload(request, '好.md', '先检查告警'),
        upload(request, '空.md', '# 仅有标题', old.manual),
        upload(request, '待替换.md', '旧资料'),
      ])
      const { jobId } = await post(request, documents, items)
      await upload(request, '新版.md', '新资料', items[2].manual)
      const login = async () => {
        await restart()
        await ready(request)
        await post(request, '/api/account-session', user)
      }
      await login()
      await expect.poll(async () => (await get(request, documents))[0]?.state, { timeout: 30000 }).toBe('partial')
      const [job] = await get(request, documents)
      expect(job.id).toBe(jobId)
      expect(job.items).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: '好.md', state: 'success', lastSuccess: expect.any(String) }),
        expect.objectContaining({ name: '空.md', state: 'failed', step: expect.stringContaining('正文为空') }),
        expect.objectContaining({ name: '待替换.md', state: 'failed', step: expect.stringContaining('版本变化') }),
      ]))
      expect((await get(request, '/api/manuals/' + old.manual)).latestAvailableVersion.number).toBe(1)
      expect((await get(request, '/api/manuals/' + items[2].manual)).latestAvailableVersion.number).toBe(2)
      expect(await get(request, '/api/manuals/' + items[0].manual + '/passages?q=告警')).toEqual(['先检查告警'])
      await login()
      expect(await get(request, jobs)).toEqual([job])
    })
  })
})
