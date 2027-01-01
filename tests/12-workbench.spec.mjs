import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'

const git = 'http://127.0.0.1:18173'
const login = api => post(api, '/api/accounts', { account: 'report-' + randomUUID(), password: 'report-test' })
async function post(api, url, data = {}) {
  const r = await api.post(url, { data })
  expect(r.status(), await r.text()).toBe(200)
  return r.json()
}
async function ready(api) {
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
  return { root, url, legacy, data }
}

test('工作台完成必须由本人先阅读，重复请求只写一次完成审计', async ({ page }) => {
  const api = page.request
  const { url, legacy, data } = await ready(api)
  const finish = () => api.post(url + '/complete', { data })
  expect((await finish()).status()).toBe(409)
  expect((await api.post(url + '/complete', { data, headers: { Origin: 'https://untrusted.invalid' } })).status()).toBe(403)
  expect((await api.post(url + '/complete', { data, headers: { 'X-Session-Generation': 'stale' } })).status()).toBe(409)
  expect((await post(api, url + '/read', data)).canComplete).toBe(true)
  const results = await Promise.all([finish(), finish()])
  expect(results.map(r => r.status()).sort()).toEqual([200, 409])
  const current = await legacy()
  expect(current.status).toBe('COMPLETED')
  expect(current.history.filter(e => e.action === '完成')).toHaveLength(1)
})

test('负责人核对精确提交，退出二次确认无副作用，确认后明确区分部署', async ({ page }, info) => {
  const { data, legacy } = await ready(page.request)
  await page.setViewportSize({ width: 375, height: 760 })
  await page.goto('/workbench/')
  await page.getByRole('button', { name: '查看摘要' }).click()
  await page.getByRole('button', { name: '查看完整报告' }).click()
  const trigger = page.getByRole('button', { name: '正式确认完成' })
  await page.getByRole('button', { name: '我已阅读最新完整报告' }).click()
  await expect(trigger).toBeVisible()
  await trigger.press('Enter')
  const confirm = page.getByRole('dialog', { name: '确认完成交付' })
  for (const text of ['报告 v1', 'production', data.sha, '#17', '!8', '不会触发部署'])
    await expect(confirm).toContainText(text)
  expect(await confirm.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  await page.screenshot({ path: info.outputPath('confirm.png') })
  await page.keyboard.press('Escape')
  await expect(trigger).toBeFocused()
  expect((await legacy()).completed).toBe(false)
  await trigger.click()
  await confirm.getByRole('button', { name: '确认完成', exact: true }).click()
  await expect(page.getByRole('dialog', { name: '完整报告' })).toContainText('已确认交付')
  await expect(trigger).toHaveCount(0)
  expect((await legacy()).completed).toBe(true)
})

for (const action of ['transfer', 'cancel']) {
  test('完成与 ' + action + ' 竞争时只接受一次决定', async ({ page, request }) => {
    const api = page.request
    const { url, root, legacy, data } = await ready(api)
    const { account } = await login(request)
    await post(api, root + '/members', { account })
    await post(request, root + '/accept')
    await post(api, url + '/read', data)
    const command = url.replace('/workbench', '') + '/' + action
    const responses = await Promise.all([
      api.post(command, { data: { account, reason: '范围改变', responsibilityVersion: data.responsibilityVersion } }),
      api.post(url + '/complete', { data }),
    ])
    expect(responses.filter(r => r.ok())).toHaveLength(1)
    expect([403, 409]).toContain(responses.find(r => !r.ok()).status())
    const after = await legacy()
    const decisions = after.history.filter(e => ['完成', '转交', '取消'].includes(e.action))
    expect(decisions).toHaveLength(1)
    expect(after.completed).toBe(responses[1].ok())
    if (responses[0].ok() && action === 'transfer') {
      expect(after.owner).toBe(account)
      expect(after.read).toBe(false)
    }
  })
}

const versions = [{ repositoryId: 31, mr: 12, sha: 'a'.repeat(40) }, { repositoryId: 21, mr: 12, sha: 'b'.repeat(40) }]
async function joint(api, user) {
  await login(api)
  const { id } = await post(api, '/api/projects', { name: '跨仓复验' })
  const root = '/api/projects/' + id
  await post(api, '/api/gitlab/token', { token: 'pat-' + user })
  await post(api, root + '/repositories', { repositoryIds: [32, 31, 21] })
  const draft = await post(api, root + '/tasks/drafts', {
    issueRepositoryId: 32, issue: 12, environment: 'production', mergeRequests: versions,
  })
  const start = await post(api, root + '/tasks/' + draft.id + '/start', { version: 1 })
  const url = '/api/workbench/projects/' + id + '/tasks/' + draft.id
  const data = { responsibilityVersion: start.responsibilityVersion, revision: 1, versions }
  expect((await post(api, url + '/read', data)).canComplete).toBe(true)
  return { url, data }
}

test('多仓精确匹配，不接受漏项、增项、重复、错误仓库或过期任期', async ({ request: api }) => {
  test.setTimeout(90000)
  const { url, data } = await joint(api, 981)
  const [a, b] = versions
  const other = { ...b, repositoryId: 55 }
  for (const patch of [{ versions: [a] }, { versions: [a, b, other] }, { versions: [a, a] },
    { versions: [a, other] }, { revision: 2 }, { responsibilityVersion: data.responsibilityVersion + 1 }]) {
    expect((await api.post(url + '/complete', { data: { ...data, ...patch } })).status()).toBe(409)
  }
  expect((await post(api, url + '/complete', { ...data, versions: [b, a] })).completed).toBe(true)
})

for (const [user, mode] of [[982, 'concurrent'], [983, 'concurrent-review'], [984, 'failure']]) {
  test('跨仓核对时拒绝旧确认并保留变化 ' + mode, async ({ request: api }) => {
    test.setTimeout(60000)
    const { url, data } = await joint(api, user)
    if (mode === 'failure') {
      await post(api, git + '/integration?duringReview&user=' + user, [{
        scenario: '联调失败后最多重试 5 次。', versions, environment: 'production', result: 'fail',
      }])
    } else {
      await post(api, git + '/source-state?user=' + user + '&repo=' + mode + '&mode=update')
    }
    expect((await api.post(url + '/complete', { data })).status()).toBe(409)
    const report = await post(api, url + '/report')
    expect(report).toMatchObject({ status: 'IN_PROGRESS', read: false, canComplete: false })
    const latest = report.snapshots.at(-1)
    expect(latest.revision).toBeGreaterThan(1)
    if (mode === 'concurrent') expect(latest.versions[0].sha).toBe('c'.repeat(40))
    if (mode === 'concurrent-review') expect(latest.items[0].merges[0].review).toBe('审批规则尚未满足')
    if (mode === 'failure') expect(latest.items[1].integrationTest).toBe('结果矛盾')
  })
}

test('同一任期旧项目页与工作台同时完成只追加一次终态，转交后两端旧确认均失效',async({page,request})=>{
  test.setTimeout(90000)
  const api=page.request
  const {url,root,legacy,data}=await ready(api)
  const old=url.replace('/workbench','')
  const tab=await page.context().newPage()
  await tab.goto('/projects.html?project='+root.split('/').at(-1))
  await tab.getByRole('button',{name:'查看交付任务'}).click()
  await page.goto('/workbench/')
  await page.getByRole('button',{name:'查看摘要'}).click()
  await page.getByRole('button',{name:'查看完整报告'}).click()
  await post(api,old+'/read',data)
  const responses=await Promise.all([tab.request.post(old+'/complete',{data}),api.post(url+'/complete',{data})])
  expect(responses.map(r=>r.status()).sort()).toEqual([200,409])
  const closed=await legacy()
  expect(closed.status).toBe('COMPLETED')
  expect(closed.history.filter(e=>e.action==='完成')).toHaveLength(1)
  expect((await post(api,url+'/report')).status).toBe('COMPLETED')
  const {account}=await login(request)
  await post(api,root+'/members',{account})
  await post(request,root+'/accept')
  const second=await post(api,root+'/tasks',{issue:17,mr:8,environment:'staging'})
  const transfer=root+'/tasks/'+second.id
  const stamp={revision:second.snapshots[0].revision,sha:second.snapshots[0].sha,responsibilityVersion:second.responsibilityVersion}
  await post(api,transfer+'/read',stamp)
  await post(api,transfer+'/transfer',{account,responsibilityVersion:stamp.responsibilityVersion})
  for(const path of [transfer,transfer.replace('/api/','/api/workbench/')]) {
    expect([403,409]).toContain((await api.post(path+'/complete',{data:stamp})).status())
  }
  const current=await (await api.get(transfer)).json()
  expect(current).toMatchObject({owner:account,read:false,status:'IN_PROGRESS'})
  expect(current.history.map(e=>e.action)).toEqual(['创建','转交'])
})
