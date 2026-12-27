import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'

import { createServer } from 'node:http'
import { once } from 'node:events'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { startApp, stop } from './runtime-app.mjs'

const git = 'http://127.0.0.1:18173'
const login = api => post(api, '/api/accounts', { account: 'report-' + randomUUID(), password: 'report-test' })
async function post(api, url, data = {}) {
  const r = await api.post(url, { data })
  expect(r.status(), await r.text()).toBe(200)
  return r.json()
}
const state = (user, repo, mode) => git + '/source-state?user=' + user + '&repo=' + repo + '&mode=' + mode
const multi = async (api, user) => {
  await login(api)
  const { id } = await post(api, '/api/projects', { name: '核对联调' })
  const root = '/api/projects/' + id
  await post(api, '/api/gitlab/token', { token: 'pat-' + user })
  await post(api, root + '/repositories', { repositoryIds: [32, 31, 21] })
  const draft = await post(api, root + '/tasks/drafts', {
    issueRepositoryId: 32, issue: 12, environment: 'production', configuration: 'blue',
    mergeRequests: [{ repositoryId: 31, mr: 12 }, { repositoryId: 21, mr: 12 }],
  })
  const legacy = root + '/tasks/' + draft.id
  await post(api, legacy + '/start', { version: 1 })
  return { root, legacy, url: '/api/workbench/projects/' + id + '/tasks/' + draft.id }
}

test('联调要求精确组合、配置和环境，审批与单仓证据分列，授权变化清除旧报告', async ({ page, request }, info) => {
  test.setTimeout(90000)
  const api = page.request
  const { root, url } = await multi(api, 971)
  const opened = await post(api, url + '/report')
  const latest = opened.snapshots.at(-1)
  const [single, joint] = latest.items
  expect(opened).toMatchObject({ read: false, canRead: true })
  expect(single.test).toBe('通过')
  expect(single.merges[0].deployment).toMatchObject([{ quote: '部署 #73' }])
  expect(latest.deployment).toEqual([])
  expect(joint).toMatchObject({ integrationTest: '待测试', merges: [{ test: '通过' }, { test: '通过' }] })
  expect(joint.todo).toContain('补充联调测试证据')
  const versions = latest.versions
  const body = { revision: latest.revision, responsibilityVersion: opened.responsibilityVersion, versions }
  const read = (client, data) => client.post(url + '/read', { data })
  expect((await read(api, { ...body, versions: versions.slice(1) })).status()).toBe(409)
  const pass = { environment: 'production', configuration: 'blue', scenario: joint.scenario, result: 'pass', versions }
  const runs = rows => post(api, git + '/integration?user=971', rows)
  await runs([{ ...pass, configuration: 'test' }, { ...pass, environment: 'staging' },
    { ...pass, versions: [{ ...versions[0], sha: 'd'.repeat(40) }, versions[1]] }])
  expect((await post(api, url + '/report')).snapshots.at(-1).items[1].integrationTest).toBe('待测试')
  await page.setViewportSize({ width: 360, height: 740 })
  await page.goto('/workbench/')
  await page.getByRole('button', { name: '查看摘要' }).press('Enter')
  await page.getByRole('button', { name: '查看完整报告' }).press('Enter')
  const panel = page.getByRole('dialog', { name: '完整报告' })
  await expect(panel).toContainText('联调未知', { timeout: 15000 })
  const independent = panel.getByRole('article').filter({ hasText: single.scenario }).first()
  await expect(independent).toContainText('交付决定 · 尚未确认')
  await expect(independent).toContainText('存在匹配的部署记录')
  await expect(panel.getByRole('article').filter({ hasText: joint.scenario }).first()).toContainText('部署未知')
  await expect(panel).toContainText('审批规则尚未满足')
  expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  await page.screenshot({ path: info.outputPath('report.png') })
  await runs([pass])
  expect((await read(api, body)).status()).toBe(409)
  const refresh = await post(api, url + '/report')
  expect(refresh.snapshots.at(-1).items[1].integrationTest).toBe('通过')
  expect(refresh.read).toBe(false)

  const member = await login(request)
  await post(api, root + '/members', { account: member.account })
  await post(request, root + '/accept')
  await post(request, '/api/gitlab/token', { token: 'pat-972' })
  expect((await read(request, body)).status()).toBe(403)
  await page.reload()
  await page.getByRole('button', { name: '查看摘要' }).click()
  await page.getByRole('button', { name: '查看完整报告' }).click()
  await expect(panel).toContainText('联调通过', { timeout: 15000 })
  await expect(panel).toContainText('team/pay')
  await api.post(state(971, 21, 'revoke'))
  try {
    await expect(page.locator('body')).not.toContainText('team/pay', { timeout: 15000 })
    await expect(page.locator('body')).not.toContainText('联调通过')
    const partial = await post(api, url + '/report')
    expect(partial.canRead).toBe(false)
    expect(partial.snapshots.at(-1).items[0].merges[0].deployment).toMatchObject([{ quote: '部署 #73' }])
    expect(JSON.stringify(partial)).not.toContain('team/pay')
    expect(partial.snapshots.at(-1).items.map(i => i.scenario)).toEqual([single.scenario])
    expect((await read(api, { ...body, revision: refresh.snapshots.at(-1).revision })).status()).toBe(409)
  } finally { await api.delete(state(971, 21, 'revoke')) }
})

test('单仓完整报告仅明确阅读精确版本后生效，旧入口共用资格，跨站与陈旧请求被拒绝', async ({ page }, info) => {
  test.setTimeout(60000)
  const api = page.request
  await login(api)
  const { id } = await post(api, '/api/projects', { name: '单仓交付' })
  const root = '/api/projects/' + id
  const repo = 'delivery/explicit-' + randomUUID().replaceAll('-', '')
  await post(api, root + '/repository', { repository: repo })
  await post(api, root + '/connection', { token: 'full-' + repo })
  expect((await api.post(git + '/delivery-stage', { params: { repo, stage: 'passed' } })).ok()).toBeTruthy()
  const task = await post(api, root + '/tasks', { issue: 17, mr: 8, environment: 'production' })
  const url = '/api/workbench/projects/' + id + '/tasks/' + task.id
  const legacy = async () => (await api.get(root + '/tasks/' + task.id)).json()
  const data = { responsibilityVersion: task.responsibilityVersion, revision: 1, sha: task.snapshots[0].sha }
  for (const path of ['/report', '/read']) {
    expect((await api.post(url + path, { data, headers: { Origin: 'https://untrusted.invalid' } })).status()).toBe(403)
    expect((await api.post(url + path, { data, headers: { 'X-Session-Generation': 'stale' } })).status()).toBe(409)
  }
  expect((await api.post(url + '/read', { data: { ...data, sha: data.sha.slice(0, 8) } })).status()).toBe(409)
  await page.goto('/workbench/')
  await page.getByRole('button', { name: '查看摘要' }).click()
  const trigger = page.getByRole('button', { name: '查看完整报告' })
  const opened = page.waitForResponse(r => r.url().endsWith(url + '/report'))
  await trigger.click()
  const response = await opened
  expect(response.headers()['cache-control']).toContain('no-store')
  expect(response.headers()['x-report-access']).toBeTruthy()
  const panel = page.getByRole('dialog', { name: '完整报告' })
  await expect(panel).toContainText('报告 v1')
  expect(await legacy()).toMatchObject({ read: false, history: task.history })
  await page.screenshot({ path: info.outputPath('report-single.png') })
  await panel.getByRole('button', { name: '我已阅读最新完整报告' }).click()
  await expect(panel).toContainText('负责人已阅读本版报告', { timeout: 15000 })
  expect(await legacy()).toMatchObject({ read: true, completed: false, history: task.history })
  await panel.getByRole('button', { name: '返回摘要' }).click()
  await expect(trigger).toBeFocused()
})

test('同一抽屉两轮访问复核不新增快照、阅读、历史或模型请求，辅助仓撤权后不可阅读', async ({ browser }, info) => {
  test.setTimeout(120000)
  const port = 24509
  const baseURL = 'http://127.0.0.1:' + port
  const page = await browser.newPage({ baseURL })
  const api = page.request
  const jar = resolve(process.env.MANUAL_TEST_JAR || 'target/manual-workspace-0.1.0.jar')
  const file = info.outputPath('report')
  const run = (cmd, ...args) => execFileSync(cmd, args, { cwd: info.outputDir, encoding: 'utf8', windowsHide: true })
  const h2 = run('jar', 'tf', jar).split(/\r?\n/).find(name => /^BOOT-INF\/lib\/h2-.*\.jar$/.test(name))
  run('jar', 'xf', jar, h2)
  const db = 'jdbc:h2:file:' + file.replaceAll('\\', '/') + ';MODE=PostgreSQL;AUTO_SERVER=TRUE'
  const password = randomUUID()
  let calls = 0
  const model = createServer(async (req, res) => {
    calls++
    let body = ''
    for await (const chunk of req) body += chunk
    const response = await fetch('http://127.0.0.1:18082/v1/chat/completions', {
      method: 'POST', body, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-only' },
    })
    res.writeHead(response.status, { 'Content-Type': response.headers.get('content-type') || 'application/json' })
    res.end(Buffer.from(await response.arrayBuffer()))
  })
  model.listen(0, '127.0.0.1')
  await once(model, 'listening')
  const endpoint = 'http://127.0.0.1:' + model.address().port + '/v1/chat/completions'
  const app = startApp(port, 18174, {
    JAVA_TOOL_OPTIONS: (process.env.JAVA_TOOL_OPTIONS ?? '') + ' -Dh2.bindAddress=127.0.0.1',
    DELIVERY_JDBC_URL: db, DELIVERY_DB_USER: 'synthetic', DELIVERY_DB_PASSWORD: password,
    WORKBENCH_ENABLED: 'true', DELIVERY_SYNC_PERIOD_MS: '3600000',
    MANUAL_MODEL_URL: endpoint,
    MANUAL_MODEL_GRANTS: [endpoint, 'test-model', 'projects', 'question,manual,code,log', 0].join('|'),
  })
  const revoke = state(976, 21, 'revoke')
  try {
    await expect.poll(async () => (await api.get('/projects.html').catch(() => null))?.status(),
      { timeout: 35000 }).toBe(200)
    const { url } = await multi(api, 976)
    const task = url.split('/').at(-1)
    expect(task).toMatch(/^[a-f0-9-]{36}$/)
    function stored() {
      const rows = run('java', '-cp', h2, 'org.h2.tools.Shell', '-url', db, '-user', 'synthetic', '-password', password,
        '-sql', `select count(*) as snapshots from delivery_task_snapshot where task='${task}';
          select viewed_revision, viewed_by, viewed_at, completed from delivery_task where id='${task}';
          select seq, action, actor, assignee, occurred from delivery_task_event where task='${task}' order by seq`)
      expect(rows).not.toContain('Error:')
      expect(rows).toMatch(/SNAPSHOTS\s+[1-9]/i)
      expect(rows).toMatch(/null\s*\| null\s*\| null\s*\| FALSE/i)
      return { rows: rows.replace(/\(\d+ (?:rows?|rows? affected), \d+ ms\)/g, ''), calls }
    }
    await page.goto('/workbench/')
    await page.getByRole('button', { name: '查看摘要' }).click()
    const opened = page.waitForResponse(r => r.url().endsWith(url + '/report'))
    await page.getByRole('button', { name: '查看完整报告' }).click()
    const baseline = await (await opened).json()
    expect(baseline).toMatchObject({ read: false, canRead: true })
    const panel = page.getByRole('dialog', { name: '完整报告' })
    await expect(panel).toContainText('team/pay')
    const before = stored()
    expect(before.calls).toBeGreaterThan(0)
    // New evidence should be considered only when explicitly refreshing the report.
    const { versions, revision, items } = baseline.snapshots.at(-1)
    await post(api, git + '/integration?user=976', [{
      environment: 'production', configuration: 'blue', scenario: items[1].scenario, result: 'pass', versions,
    }])
    for (let i = 0; i < 2; i++) {
      const response = await page.waitForResponse(r => r.url().endsWith(url + '/report/access'))
      expect(response.status()).toBe(200)
      expect(stored()).toEqual(before)
      await expect(panel).toContainText('team/pay')
    }
    console.log({ checks: 2, snapshots: baseline.snapshots.length, history: baseline.history.length,
      read: baseline.read, modelCallsAtOpen: before.calls, modelCallsAfterChecks: calls })
    await api.post(revoke)
    await expect(page.locator('body')).not.toContainText('team/pay', { timeout: 15000 })
    const partial = await post(api, url + '/report')
    expect(partial).toMatchObject({ read: false, canRead: false })
    expect(JSON.stringify(partial)).not.toContain('team/pay')
    const data = { versions, revision, responsibilityVersion: baseline.responsibilityVersion }
    expect((await api.post(url + '/read', { data })).status()).toBe(409)
    expect(stored()).toEqual(before)
  } finally {
    try {
      await api.delete(revoke)
      await post(api, git + '/integration?user=976', [])
    } finally {
      model.close()
      await Promise.all([page.close(), stop(app)])
    }
  }
})
