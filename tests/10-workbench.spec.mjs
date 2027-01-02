import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'

const git = 'http://127.0.0.1:18173'
const button = (page, name) => page.getByRole('button', { name, exact: true })
const picks = [{ repositoryId: 31, mr: 12 }, { repositoryId: 21, mr: 12 }]
const ticket = { issueRepositoryId: 32, issue: 12, environment: 'production', configuration: 'blue', mergeRequests: picks }
const account = () => ({ account: 'draft-' + randomUUID(), password: 'draft-test-only' })
async function post(api, url, data = {}) {
  const response = await api.post(url, { data })
  expect(response.status(), await response.text()).toBe(200)
  return response.json()
}
async function setup(page, user) {
  const api = page.request
  await post(api, '/api/accounts', account())
  const { id } = await post(api, '/api/projects', { name: '跨仓交付' })
  const root = '/api/projects/' + id
  await post(api, '/api/gitlab/token', { token: 'pat-' + user })
  await post(api, root + '/repositories', { repositoryIds: [32, 31, 21] })
  return { api, root, tasks: root + '/tasks', entry: '/workbench/p/' + id }
}

test('失权后只返回可编辑的需求及可读 MR，拒绝旧代次和非负责人，修正前不能开始', async ({ page, request }) => {
  const { api, root, tasks, entry } = await setup(page, 965)
  const draft = await post(api, tasks + '/drafts', ticket)
  const url = tasks + '/' + draft.id
  const guest = account()
  await post(request, '/api/accounts', guest)
  await post(api, root + '/members', { account: guest.account })
  await post(request, root + '/accept')
  expect((await request.put(url + '/draft', { data: { ...ticket, version: 1 } })).status()).toBe(403)
  expect((await request.post(url + '/start', { data: { version: 1 } })).status()).toBe(403)
  const revoke = git + '/source-state?user=965&repo=21&mode=revoke'
  await page.goto(entry)
  await button(page, '交付草稿').click()
  const panel = page.getByRole('dialog')
  await panel.getByRole('button', { name: new RegExp(draft.id.slice(0, 8)) }).click()
  await expect(panel).toContainText('team/pay !12')
  await api.post(revoke)
  try {
    await expect(panel).toContainText('请重新保存', { timeout: 15000 })
    await expect(panel).not.toContainText('team/pay')
    const scope = await api.get(url + '/scope')
    expect(scope.status()).toBe(200)
    expect(scope.headers()['cache-control']).toContain('no-store')
    expect(await scope.json()).toMatchObject({ target: { issue: 12 }, repair: true, mergeRequests: [picks[0]] })
    expect(await scope.text()).not.toContain('team/pay')
    const stale = { 'X-Session-Generation': 'stale' }
    expect((await api.post(url + '/copy', { headers: stale })).status()).toBe(409)
    expect((await api.post(url + '/start', { data: { version: 1 } })).status()).toBe(404)
    const copy = await post(api, url + '/copy')
    expect(copy.mergeRequests).toMatchObject([picks[0]])
    expect(JSON.stringify(copy)).not.toContain('team/pay')

    await expect(button(panel, '确认开始核对')).toBeDisabled()
    await button(panel, '保存草稿').click()
    await expect(button(panel, '确认开始核对')).toBeEnabled()
    const current = await (await api.get(url)).json()
    expect(current).toMatchObject({ draftVersion: 2, snapshots: [], read: false, mergeRequests: [picks[0]] })
    expect(current.history.map(event => event.action)).toEqual(['创建草稿', '修改草稿'])
    await button(panel, '确认开始核对').click()
    await expect(panel).toContainText('清单已锁定', { timeout: 15000 })
    await expect(panel).not.toContainText('team/pay')
    await expect(button(panel, '保存草稿')).toHaveCount(0)
    const started = await (await api.get(url)).json()
    expect(started).toMatchObject({ status: 'IN_PROGRESS', read: false, mergeRequests: [picks[0]] })
  } finally {
    await api.delete(revoke)
  }
})

test('窄屏键盘创建同号 MR，旧版本和双标签重复开始被拒绝，复制保留原失败记录', async ({ page }, info) => {
  test.setTimeout(90000)
  const user = 966
  const { api, tasks, entry } = await setup(page, user)
  await page.setViewportSize({ width: 360, height: 740 })
  await page.goto(entry)
  const trigger = button(page, '交付草稿')
  await trigger.press('Enter')
  const panel = page.getByRole('dialog')
  await button(panel, '新建草稿').press('Enter')
  await panel.getByLabel('需求仓库').selectOption('32')
  await panel.getByLabel('需求编号').fill('12')
  await panel.getByLabel('目标环境').fill('production')
  for (const repo of ['31', '21']) {
    await panel.getByLabel('MR 所属仓库').selectOption(repo)
    await panel.getByLabel('MR 编号').fill('12')
    await button(panel, '添加 MR').click()
  }
  expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  await button(panel, '保存草稿').click()
  await expect(panel).toContainText('草稿 v1')
  await page.screenshot({ path: info.outputPath('draft.png') })
  const [draft] = await (await api.get(tasks)).json()
  const url = tasks + '/' + draft.id
  await panel.getByLabel('配置').fill('blue')
  await expect(button(panel, '确认开始核对')).toBeDisabled()
  await button(panel, '保存草稿').click()
  await expect(panel).toContainText('草稿 v2')
  const edit = version => api.put(url + '/draft', { data: { ...ticket, version, mergeRequests: [picks[0]] } })
  expect((await edit(1)).status()).toBe(409)
  expect((await edit(2.5)).status()).toBe(400)
  const start = version => api.post(url + '/start', { data: { version } })
  expect((await start(1)).status()).toBe(409)
  expect((await start('2')).status()).toBe(400)
  // Hold the first report beyond H2's default two-second project lock wait.
  const gate = git + '/hold-repository?key=' + user + '/31'
  await api.put(gate)
  const first = start(2)
  let second
  try {
    await expect.poll(async () => (await (await api.get(gate)).json()).reading).toBe(true)
    second = start(2)
    await Promise.race([second, new Promise(resolve => setTimeout(resolve, 3100))])
  } finally { await api.delete(gate) }
  const results = await Promise.all([first, second])
  expect(results.map(r => r.status()).sort()).toEqual([200, 409])
  const locked = await results.find(r => r.ok()).json()
  expect(locked).toMatchObject({ read: false, status: 'IN_PROGRESS', mergeRequests: picks,
    snapshots: [{ revision: 1, configuration: 'blue', environment: 'production' }] })
  expect(locked.history.map(e => e.action)).toEqual(['创建草稿', '修改草稿', '开始核对'])
  expect((await edit(2)).status()).toBe(409)
  await expect(panel).toContainText('已锁定', { timeout: 15000 })
  await expect(button(panel, '添加 MR')).toHaveCount(0)
  await expect(panel).not.toContainText('已保存草稿。')
  await page.screenshot({ path: info.outputPath('locked.png') })
  await post(api, git + '/integration?user=' + user, [{
    scenario: locked.snapshots[0].items[1].scenario, environment: 'production', configuration: 'blue',
    result: 'fail', versions: [{ ...picks[0], sha: 'a'.repeat(40) }, { ...picks[1], sha: 'b'.repeat(40) }],
  }])
  const failed = await (await api.get(url)).json()
  expect(failed.snapshots.at(-1).items[1].test).toBe('失败')
  await button(panel, '复制为新草稿').click()
  await expect(panel).toContainText('草稿 v1')
  await button(panel, '移除 team/pay !12').click()
  await button(panel, '保存草稿').click()
  await expect(panel).toContainText('草稿 v2')
  const original = await (await api.get(url)).json()
  expect(original.mergeRequests).toEqual(locked.mergeRequests)
  expect(original.snapshots).toEqual(failed.snapshots)
  expect(original.history).toEqual(failed.history)
  await page.keyboard.press('Escape')
  await expect(trigger).toBeFocused()
})

test('逐仓读取期间解除关联或暂停项目连接，不返回旧路径或 MR', async ({ page }) => {
  const { api, root, tasks } = await setup(page, 968)
  const draft = await post(api, tasks + '/drafts', { ...ticket, mergeRequests: [picks[1], picks[0]] })
  const scope = tasks + '/' + draft.id + '/scope'
  const gate = git + '/hold-repository?key=968/31'
  async function interrupt(read, change) {
    expect((await api.put(gate)).ok()).toBe(true)
    const pending = read()
    try {
      await expect.poll(async () => (await (await api.get(gate)).json()).reading).toBe(true)
      await change()
    } finally {
      await api.delete(gate)
    }
    return pending
  }
  const detach = async () => expect((await api.delete(root + '/repositories/21')).status()).toBe(200)
  const attach = () => post(api, root + '/repositories', { repositoryIds: [21] })
  const sources = await interrupt(() => api.get(tasks + '/sources'), detach)
  expect(sources.status()).toBe(200)
  expect((await sources.json()).sources.map(source => source.id)).toEqual([31, 32])
  expect(await sources.text()).not.toContain('team/pay')
  await attach()
  const hidden = await interrupt(() => api.get(scope), detach)
  expect(hidden.status()).toBe(200)
  expect(await hidden.json()).toMatchObject({ repair: true, target: { issue: 12 }, mergeRequests: [picks[0]] })
  expect(await hidden.text()).not.toContain('team/pay')
  await attach()
  const detached = await interrupt(() => api.put(tasks + '/' + draft.id + '/draft', {
    data: { ...ticket, version: 1, mergeRequests: [picks[1], picks[0]] },
  }), detach)
  expect([404, 409]).toContain(detached.status())
  expect((await (await api.get(scope)).json()).draftVersion).toBe(1)
  await attach()
  const paused = await interrupt(() => api.get(scope), async () => {
    expect((await api.delete(root + '/connection')).status()).toBe(200)
  })
  expect([404, 409]).toContain(paused.status())
  expect(await paused.text()).not.toMatch(/team\/(pay|docs|frontend)/)
})

test('需求、仓库和 MR 的小数编号不能截断后写入草稿', async ({ page }) => {
  const { api, tasks } = await setup(page, 969)
  for (const invalid of [
    { issue: 12.5 }, { issueRepositoryId: 32.5 },
    { mergeRequests: [{ repositoryId: 31.5, mr: 12 }] },
    { mergeRequests: [{ repositoryId: 31, mr: 12.5 }] },
    { mr: 12.5, mergeRequests: null },
  ]) {
    const response = await api.post(tasks + '/drafts', { data: { ...ticket, ...invalid } })
    expect(response.status()).toBe(400)
  }
  expect(await (await api.get(tasks)).json()).toEqual([])
})

test('轮询新仓库不清空草稿，临时 MR 撤权后移除，另一标签锁定后停止编辑', async ({ page }, info) => {
  test.setTimeout(75000)
  const { api, root, tasks, entry } = await setup(page, 975)
  const draft = await post(api, tasks + '/drafts', { ...ticket, mergeRequests: [picks[0]] })
  await page.goto(entry)
  await button(page, '交付草稿').click()
  const panel = page.getByRole('dialog')
  await panel.getByRole('button', { name: new RegExp(draft.id.slice(0, 8)) }).click()
  await panel.getByLabel('需求编号').fill('42')
  await panel.getByLabel('配置').fill('green')
  await panel.getByLabel('目标环境').fill('test')
  await panel.getByLabel('MR 所属仓库').selectOption('21')
  await panel.getByLabel('MR 编号').fill('12')
  await button(panel, '添加 MR').click()
  await panel.getByLabel('MR 编号').fill('13')
  await post(api, root + '/repositories', { repositoryIds: [12] })
  await expect(panel.getByLabel('需求仓库').locator('option[value="12"]')).toHaveCount(1, { timeout: 15000 })
  await expect(panel.getByLabel('需求编号')).toHaveValue('42')
  await expect(panel.getByLabel('配置')).toHaveValue('green')
  await expect(panel.getByLabel('目标环境')).toHaveValue('test')
  await expect(panel.getByLabel('MR 编号')).toHaveValue('13')
  await expect(panel).toContainText('team/pay !12')
  const revoke = git + '/source-state?user=975&repo=21&mode=revoke'
  await api.post(revoke)
  try {
    await expect(panel).toContainText('临时选择', { timeout: 15000 })
    await expect(panel).not.toContainText('team/pay')
    await expect(panel.getByLabel('MR 编号')).toHaveValue('')
    await expect(button(panel, '确认开始核对')).toBeDisabled()
    await page.screenshot({ path: info.outputPath('revoked.png') })
    await post(api, tasks + '/' + draft.id + '/start', { version: 1 })
    await expect(panel).toContainText('清单已锁定', { timeout: 15000 })
    await expect(panel.getByLabel('配置')).toHaveCount(0)
    await expect(button(panel, '保存草稿')).toHaveCount(0)
  } finally { await api.delete(revoke) }
})
