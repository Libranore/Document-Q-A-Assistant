import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'

async function post(api, url, data) {
  const response = await api.post(url, { data })
  expect(response.status(), await response.text()).toBe(200)
  return response.json()
}
async function setup(api) {
  await post(api, '/api/accounts', { account: 'scope-' + randomUUID(), password: 'synthetic-only' })
  const root = '/api/projects/' + (await post(api, '/api/projects', { name: '支付' })).id
  const upload = count => ({ filename: '支付重试.md', text: '正式环境支付失败后最多重试 ' + count + ' 次。' })
  const { id } = await post(api, root + '/documents', upload(1))
  for (const n of [2, 3, 99]) await post(api, root + '/documents/' + id + '/versions', upload(n))
  return { root, pages: [{ document: id, version: 3 }] }
}

test('共享资料发布后立即按精确版本查询，优先补查也能读到刚提交的版本', async ({ request: api }) => {
  await post(api, '/api/accounts', { account: 'publish-' + randomUUID(), password: 'synthetic-only' })
  // Exercise consecutive writes and reads within a single clock tick. Never retry a missing version.
  for (let i = 0; i < 12; i++) {
    const root = '/api/projects/' + (await post(api, '/api/projects', { name: '范围' + i })).id
    const doc = await post(api, root + '/documents', { filename: '支付.md', text: '正式环境支付失败后最多重试 3 次。' })
    const references = [{ document: doc.id, version: 1 }]
    const first = await post(api, root + '/questions/selected', {
      question: '正式环境支付失败后最多重试几次？', scope: { mode: 'strict', references },
    })
    expect(first.answer).toContain('3 次')
    await post(api, root + '/documents', { filename: '退款.md', text: '沙箱退款最多重试 7 次。' })
    const next = await post(api, root + '/questions/selected', {
      question: '沙箱退款最多重试几次？', scope: { mode: 'prefer', references },
    })
    expect(next.scope).toContain('退款.md')
    expect(next.answer).toContain('7 次')
  }
})

test('严格模式不能空选、忽略失效来源或在追问中隐式扩围', async ({ request: api }) => {
  const { root, pages } = await setup(api)
  const question = '正式环境支付失败后最多重试几次？'
  const ask = data => api.post(root + '/questions', { data: { question, ...data } })
  expect((await ask({ scope: { mode: 'strict' } })).status()).toBe(400)
  expect((await ask({ scope: { mode: 'unsupported', pages } })).status()).toBe(400)
  expect((await ask({ scope: { mode: 'strict', pages, merges: [{ repositoryId: 21, mr: 12, sha: 'a'.repeat(40) }] } })).status()).toBe(404)
  const local = await post(api, root + '/questions', { question, scope: { repositoryId: 0 } })
  expect((await ask({ conversationId: local.id, scope: { mode: 'prefer', references: pages } })).status()).toBe(400)
  expect((await ask({ scope: { repositoryId: 0, mode: 'prefer', references: pages } })).status()).toBe(400)
  expect((await ask({ scope: { mode: 'strict', references: [...pages, { mr: 12 }] } })).status()).toBe(400)
  const scope = { mode: 'strict', references: pages, account: 'other', text: '伪造正文 99 次' }
  const first = await post(api, root + '/questions', { question, scope })
  expect(first.scope).toContain('仅使用所选资料')
  expect(first.answer).toContain('3 次')
  expect(JSON.stringify(first)).not.toContain('99 次')
  const policy = await post(api, root + '/questions/selected', { scope, question: '上线前正式环境支付失败后最多重试几次？' })
  expect(policy.answer).toContain('3 次')
  expect((await api.post(root + '/questions/selected', { data: { question } })).status()).toBe(400)
  const follow = await post(api, root + '/questions', { conversationId: first.id, question: '几次？' })
  expect(follow.answer).toContain('3 次')
  expect((await ask({ conversationId: first.id, scope: { repositoryId: 0 } })).status()).toBe(400)
  const release = await post(api, root + '/questions', { conversationId: first.id, question: '已经上线了吗？' })
  expect(release.answer).toContain('部署状态未知')
  expect(release.deliverySources).toEqual([])
  const priority = await post(api, root + '/questions', { question, conversationId: first.id, scope: { mode: 'prefer', references: pages } })
  expect(priority.scope).toContain('优先')
  expect(priority.answer).toContain('3 次')
  expect(priority.answer).not.toContain('99 次')
  expect((await ask({ scope, question: '改查 V4 的要求' })).status()).toBe(400)
  await post(api, root + '/documents', { filename: '退款.md', text: '沙箱退款最多重试 7 次。' })
  const extra = await post(api, root + '/questions', { question: '沙箱退款最多重试几次？', scope: { mode: 'prefer', references: pages } })
  expect(extra.scope).toContain('补查来源')
  expect(extra.scope).toContain('退款.md')
})

test('按仓库、MR 和提交限定 V3，实际调用不旁查其他版本、工单与部署', async ({ playwright }) => {
  test.setTimeout(90000)
  const { startApp, stop } = await import('./runtime-app.mjs')
  const app = startApp(18623, 18174, { DELIVERY_SYNC_PERIOD_MS: '3600000' })
  const api = await playwright.request.newContext({ baseURL: 'http://127.0.0.1:18623' })
  try {
    await expect.poll(async () => (await api.get('/projects.html').catch(() => null))?.status(), { timeout: 25000 }).toBe(200)
    const { root, pages } = await setup(api)
    await post(api, '/api/gitlab/token', { token: 'pat-9823' })
    await post(api, root + '/repositories', { repositoryIds: [21, 31] })
    await post(api, root + '/sync', {})
    const reads = async () => (await api.get('http://127.0.0.1:18173/selection-reads')).json()
    const calls = async () => (await api.get('http://127.0.0.1:18082/selection-count')).json()
    const options = await (await api.get(root + '/materials')).json()
    const merge = options.find(o => o.repositoryId === 21 && o.mr === 128)
    expect(merge).toBeTruthy()
    expect(options.some(o => o.repositoryId === 31 && o.mr === 128)).toBe(true)
    const scope = { mode: 'strict', references: [...pages, merge] }
    await reads()
    const before = await calls()
    const recommended = await post(api, '/api/workbench/recommendations', { project: root.split('/').at(-1), scope })
    expect(recommended.items.map(row => row.item)).toEqual([...pages, merge])
    const recommendedReads = await reads()
    expect(recommendedReads.some(path => path.includes('/merge_requests/128'))).toBe(true)
    for (const path of recommendedReads) {
      expect(path).toMatch(/^\/api\/v4\/projects\/21(?:$|\/repository\/tree\?per_page=1$|\/repository\/files\/Spec.md\?ref=|\/merge_requests\/128(?:$|\/notes\/31$))/)
      if (path.includes('/repository/files/')) expect(path).toContain(merge.sha)
    }
    for (const question of ['CI/CD 结果如何？', 'I/O 失败怎么处理？', '本仓库的 CI/CD 失败怎么处理？', 'TCP/IP 协议有何要求？', 'CI/CD.']) {
      const answer = await post(api,root+'/questions/selected',{question,scope})
      expect(answer.selection.merges).toEqual([merge])
      expect(answer.question).toBe(question)
      expect(answer.answer).not.toContain('99 次')
    }
    for (const question of ['team/frontend 的结果', '改查 V4', '改查 CI/CD', '切换到 TCP/IP', 'CI/CD!128', '仓库：CI/CD', 'CI/CD 以及 team/pay']) {
      expect((await api.post(root+'/questions/selected',{data:{question,scope}})).status()).toBe(400)
    }
    const first = await post(api, root + '/questions', { question: '限定范围验收，已经上线了吗？', scope })
    expect(first.answer).toContain('部署状态未知')
    expect(first.scope).toContain('!128')
    const next = await post(api, root + '/questions', { question: '正式环境支付失败后最多重试几次？', conversationId: first.id })
    expect(next.answer).not.toContain('99 次')
    expect(next.citations.length).toBeGreaterThan(0)
    for (const citation of next.citations) {
      expect([merge.sha, 'v3']).toContain(citation.sha)
      const original = await (await api.get(citation.href + '?expand=true')).json()
      expect(original.history).toEqual([])
    }
    const paths = await reads()
    expect(paths.some(path => path.includes('/merge_requests/128'))).toBe(true)
    // GitLab.verify requires the one-entry permission probe, never enumerate the repository tree.
    for (const path of paths) {
      expect(path).toMatch(/^\/api\/v4\/projects\/21(?:$|\/repository\/tree\?per_page=1$|\/repository\/files\/Spec.md\?ref=|\/merge_requests\/128(?:$|\/notes\/31$))/)
    }
    for (const path of paths.filter(path => path.includes('/repository/files/'))) expect(path).toContain(merge.sha)
    expect(await calls()).toBe(before)
    const prefer = await post(api, root + '/questions', { conversationId: next.id, question: '已经上线了吗？',
      scope: { ...scope, mode: 'prefer' } })
    expect(prefer.answer).toContain('部署状态未知')
    expect(prefer.selection.merges).toEqual([merge])
    expect(prefer.deliverySources).toEqual([])
    const follow = await post(api, root + '/questions', { conversationId: prefer.id, question: '几次？' })
    expect(follow.selection.mode).toBe('prefer')
    await api.post('http://127.0.0.1:18173/source-state?user=9823&repo=21&mode=revoke')
    expect((await api.get(root + '/conversations/' + first.id)).status()).toBe(404)
  } finally {
    await stop(app)
    await api.dispose()
  }
})

test('助手搜索精确版本，收起后保留严格选择，移除最后一项时不扩围', async ({ page }, info) => {
  const { root } = await setup(page.request)
  await page.goto('/workbench/p/' + root.split('/').at(-1))
  const click = name => page.getByRole('button', { name, exact: true }).click()
  await click('打开助手')
  await page.getByText('选择参考资料', { exact: true }).click()
  await page.getByLabel('搜索资料或版本').fill('V3')
  await page.getByLabel('支付重试.md · V3').check()
  await page.getByLabel('仅使用所选资料').check()
  await click('收起助手')
  await click('打开助手')
  await expect(page.getByText('已选 1 项 · 仅使用所选资料')).toBeVisible()
  await page.getByLabel('向助手提问').fill('正式环境支付失败后最多重试几次？')
  await click('发送问题')
  await expect(page.getByRole('article', { name: '当前会话' })).toContainText('3 次', { timeout: 12000 })
  await page.screenshot({ path: info.outputPath('strict.png') })
  await click('移除 支付重试.md · V3')
  await page.getByLabel('向助手提问').fill('已经上线了吗？')
  await click('发送问题')
  await expect(page.getByRole('alert')).toContainText('至少选择')
})

test('旧服务缺少选材入口时停止，不重发至全项目问答', async ({ page }) => {
  const { root } = await setup(page.request)
  await page.goto('/workbench/p/' + root.split('/').at(-1) + '?view=history')
  await page.getByText('选择参考资料', { exact: true }).click()
  await page.getByRole('button', { name: '浏览', exact: true }).click()
  await page.getByLabel('支付重试.md · V3').check()
  await page.getByLabel('仅使用所选资料').check()
  const paths = []
  await page.route('**/questions**', route => {
    paths.push(new URL(route.request().url()).pathname)
    return route.fulfill({ status: 404 })
  })
  await page.getByLabel('你的问题').fill('支付重试几次？')
  await page.getByRole('button', { name: '发送问题', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('选材')
  expect(paths).toEqual([root + '/questions/selected'])
})

test('独立页面失权时清除未发仓库和问题，不静默扩围', async ({ page }) => {
  test.setTimeout(75000)
  const api = page.request
  const { root } = await setup(api)
  await post(api, '/api/gitlab/token', { token: 'pat-9825' })
  await post(api, root + '/repositories', { repositoryIds: [21] })
  await post(api, root + '/sync', {})
  await page.goto('/workbench/p/' + root.split('/').at(-1) + '?view=history')
  await page.getByText('选择参考资料', { exact: true }).click()
  await page.getByLabel('仅使用所选资料').check()
  await page.getByRole('button', { name: '浏览', exact: true }).click()
  await page.getByRole('checkbox', { name: /!128/ }).first().check({ timeout: 15000 })
  await page.getByLabel('你的问题').fill('未发内容')
  const state = 'http://127.0.0.1:18173/source-state?user=9825&repo=21&mode=revoke'
  try {
    await api.post(state)
    await expect(page.getByLabel('你的问题')).toHaveValue('', { timeout: 16000 })
    await expect(page.getByText(/!128/)).toHaveCount(0)
    await expect(page.getByText('已选 0 项 · 仅使用所选资料')).toBeVisible()
  } finally { await api.delete(state) }
})

test('明确优先后只补查所选仓库、MR 与提交相符的部署，追问保留范围', async ({ playwright }) => {
  test.setTimeout(100000)
  const { startApp, stop } = await import('./runtime-app.mjs')
  const app = startApp(26623, 18174, { DELIVERY_SYNC_PERIOD_MS: '3600000' })
  const api = await playwright.request.newContext({ baseURL: 'http://127.0.0.1:26623' })
  try {
    await expect.poll(async () => (await api.get('/projects.html').catch(() => null))?.status(), { timeout: 25000 }).toBe(200)
    const { root } = await setup(api)
    await post(api, '/api/gitlab/token', { token: 'pat-9826' })
    await post(api, root + '/repositories', { repositoryIds: [32, 31, 21] })
    await post(api, root + '/sync', {})
    const draft = await post(api, root + '/tasks/drafts', {
      issueRepositoryId: 32, issue: 12, environment: 'production', configuration: 'blue',
      mergeRequests: [{ repositoryId: 31, mr: 12 }, { repositoryId: 21, mr: 12 }],
    })
    await post(api, root + '/tasks/' + draft.id + '/start', { version: 1 })
    const options = await (await api.get(root + '/materials')).json()
    const merge = options.find(m => m.repositoryId === 31 && m.mr === 12)
    expect(merge).toBeTruthy()
    const question = '上线了吗？'
    const ask = (mode, conversationId) => post(api, root + '/questions', { question, conversationId, scope: { mode, references: [merge] } })
    const strict = await ask('strict')
    expect(strict.answer).toContain('部署状态未知')
    expect(strict.deliverySources).toEqual([])
    // Advance the repository generation after the selected source was checked, before commit.
    const gate = 'http://127.0.0.1:18173/hold-repository?key=9826/31/merge'
    await api.put(gate)
    const stale = api.post(root + '/questions', { data: {
      question, conversationId: strict.id, scope: { mode: 'prefer', references: [merge] },
    } })
    try {
      await expect.poll(async () => (await (await api.get(gate)).json()).reading).toBe(true)
      await post(api, root + '/sync', {})
    } finally {
      await api.delete(gate)
    }
    expect((await stale).status()).toBe(404)
    const history = await api.get(root + '/conversations?history=true')
    expect((await history.json()).map(item => item.id)).toEqual([strict.id])
    const next = await ask('prefer', strict.id)
    expect(next.scope).toContain('补查来源')
    expect(next.answer).toContain('已上线')
    expect(next.deliverySources.some(s => s.quote === '部署 #73')).toBe(true)
    expect(next.selection.merges).toEqual([merge])
    expect(next.previousId).toBe(strict.id)
    const follow = await post(api, root + '/questions', { question, conversationId: next.id })
    expect(follow.previousId).toBe(next.id)
    expect(follow.selection.merges).toEqual([merge])
  } finally {
    await stop(app)
    await api.dispose()
  }
})

test('选材提交与普通问答校验相同来源和会话，拒绝时不新增轮次',async({request:api,baseURL})=>{
  const {root,pages}=await setup(api)
  const calls=async()=> (await api.get('http://127.0.0.1:18082/selection-count')).json()
  const before=await calls()
  const data={question:'限定范围验收，正式环境支付失败后最多重试几次？',scope:{mode:'strict',references:pages}}
  const ask=headers=>api.post(root+'/questions/selected',{data,headers})
  for(const headers of [{Origin:'https://other.invalid'},{Origin:'null'},{'Sec-Fetch-Site':'cross-site'}]) {
    expect((await ask(headers)).status()).toBe(403)
  }
  expect((await ask({'X-Session-Generation':'expired'})).status()).toBe(409)
  expect(await (await api.get(root+'/conversations?history=true')).json()).toEqual([])
  expect(await calls()).toBe(before)
  const ok=await ask({Origin:new URL(baseURL).origin})
  expect(ok.status()).toBe(200)
  expect(ok.headers()['cache-control']).toContain('no-store')
  expect((await ok.json()).answer).toContain('3 次')
})
