import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'

async function post(api, path, data) {
  const response = await api.post(path, { data })
  expect(response.status(), await response.text()).toBe(200)
  return response.json()
}
const register = api => post(api, '/api/accounts', { account: 'privacy-' + randomUUID(), password: 'synthetic-only' })

test('私人历史仅本人能删，在途模型迟到不能恢复旧链接或继续原会话', async ({ page, request }) => {
  const api = page.request
  await register(api)
  await register(request)
  const upload = await api.post('/api/manuals', { multipart: { file: {
    name: '回调.md', mimeType: 'text/markdown', buffer: Buffer.from('支付回调最多重试 3 次。'),
  } } })
  const { id } = await upload.json()
  await expect.poll(async () => (await (await api.get('/api/manuals/' + id)).json()).latestAvailableVersion?.number).toBe(1)
  const data = { question: '支付回调重试次数、重试间隔？渐进完成' + randomUUID(), manualIds: [id] }
  const running = api.post('/api/questions', { data })
  const list = async () => (await api.get('/api/conversations')).json()
  await expect.poll(async () => (await list()).length).toBe(1)
  const [{ id: conversationId }] = await list()
  const path = '/api/conversations/' + conversationId
  expect((await request.delete(path)).status()).toBe(404)
  expect((await api.delete(path)).status()).toBe(204)
  await running
  expect(await list()).toEqual([])
  expect((await api.get(path)).status()).toBe(404)
  expect((await api.post('/api/questions', { data: { ...data, conversationId } })).status()).toBe(404)
})

test('删除项目会话同时清除追问和引用，其他成员不能删除，独立共享版本仍可读', async ({ page, request }) => {
  const api = page.request
  const { account } = await register(request)
  await register(api)
  const root = '/api/projects/' + (await post(api, '/api/projects', { name: '支付' })).id
  await post(api, root + '/members', { account })
  await post(request, root + '/accept', {})
  const doc = await post(api, root + '/documents', { filename: '范围.md', text: '正式环境支付失败后最多重试 3 次。' })
  const question = '正式环境支付失败后最多重试几次？'
  const scope = { repositoryId: 0, pages: [{ document: doc.id, version: 1 }] }
  const first = await post(api, root + '/questions', { question, scope })
  const follow = await post(api, root + '/questions', { question: '几次？', conversationId: first.id })
  const path = root + '/conversations/'
  expect((await request.delete(path + first.id)).status()).toBe(404)
  const removed = await api.delete(path + follow.id)
  expect(removed.status()).toBe(200)
  expect((await removed.json()).sort()).toEqual([first.id, follow.id].sort())
  for (const url of [path + first.id, path + follow.id, first.citations[0].href])
    expect((await api.get(url)).status()).toBe(404)
  expect((await api.post(root + '/questions', { data: { question, conversationId: first.id } })).status()).toBe(404)
  expect((await post(api, root + '/questions', { question, scope })).answer).toContain('3 次')
})

test('助手明确关联历史，摘要标明来源，确认删除后同账号其他标签清空草稿', async ({ page, context }, info) => {
  const api = page.request
  await register(api)
  const project = await post(api, '/api/projects', { name: '支付' })
  const root = '/api/projects/' + project.id
  const doc = await post(api, root + '/documents', { filename: '范围.md', text: '正式环境支付失败后最多重试 3 次。' })
  const question = '正式环境支付失败后最多重试几次？'
  await post(api, root + '/questions', { question, scope: { repositoryId: 0, pages: [{ document: doc.id, version: 1 }] } })
  const other = await context.newPage()
  const button = (p, name) => p.getByRole('button', { name, exact: true })
  for (const p of [page, other]) {
    await p.goto('/workbench/p/' + project.id)
    await button(p, '打开助手').click()
    await expect(p.getByRole('heading', { name: question })).toBeVisible()
  }
  await other.getByLabel('向助手提问').fill('私密草稿')
  await button(page, '新对话').click()
  await page.getByText('关联历史会话', { exact: true }).click()
  await button(page, question).click()
  await page.getByText('会话摘要', { exact: true }).click()
  await expect(page.getByText('历史讨论不能证明交付', { exact: false })).toBeVisible()
  await expect(page.getByRole('definition').filter({ hasText: 'V1' }).first()).toBeVisible()
  await page.screenshot({ path: info.outputPath('summary.png') })
  await button(page, '删除会话').click()
  await expect(page.getByRole('dialog')).toContainText('共享版本')
  await button(page, '取消').click()
  await button(page, '删除会话').click()
  await button(page, '确认删除').click()
  await expect(other.getByLabel('向助手提问')).toHaveValue('')
  for (const p of [page, other]) await expect(p.getByText(question)).toHaveCount(0)
})

test('已保存的部署问答可以继续并保留追问链，删除后整链失效', async ({ request: api }) => {
  test.setTimeout(80000)
  await register(api)
  const repo = 'delivery/history-' + randomUUID().replaceAll('-', '')
  const root = '/api/projects/' + (await post(api, '/api/projects', { name: '核对' })).id
  await post(api, root + '/repository', { repository: repo })
  await post(api, root + '/connection', { token: 'full-' + repo })
  expect((await api.post('http://127.0.0.1:18173/delivery-stage', { params: { repo, stage: 'failed' } })).ok()).toBeTruthy()
  await post(api, root + '/tasks', { issue: 17, mr: 8, environment: 'production' })
  const question = '上线了吗？'
  const first = await post(api, root + '/questions', { question, scope: { mr: 8 } })
  expect(first.deliverySources.length).toBeGreaterThan(0)
  const next = await post(api, root + '/questions', { question, conversationId: first.id })
  expect(next.previousId).toBe(first.id)
  expect(next.deliverySources.length).toBeGreaterThan(0)
  expect((await api.delete(root + '/conversations/' + next.id)).ok()).toBe(true)
  expect((await api.get(root + '/conversations/' + first.id)).status()).toBe(404)
})

test('项目助手在 A 中关联 B，重开与追问保留出处，删除 B 只清理关联', async ({ page, request }, info) => {
  test.setTimeout(90000)
  const api = page.request
  await register(api)
  const guest = await register(request)
  const { id } = await post(api, '/api/projects', { name: '支付' })
  const root = '/api/projects/' + id
  await post(api, root + '/members', { account: guest.account })
  await post(request, root + '/accept', {})
  const file = await post(api, root + '/documents', { filename: '历史说明.md', text: '正式环境支付失败后最多重试 6 次。' })
  const ask = (client, word) => post(client, root + '/questions', { question: word + '正式环境支付失败后最多重试几次？',
    scope: { repositoryId: 0, pages: [{ document: file.id, version: 1 }] } })
  const b = await ask(api, '历史')
  const a = await ask(api, '当前')
  const other = await ask(request, '成员')
  const path = root + '/conversations/'
  const link = path + a.id + '/reference'
  // The upstream history API pages titles. References must survive a page change.
  await page.route('**/conversations?history=true*', async route => {
    const url = new URL(route.request().url())
    const second = url.searchParams.has('offset')
    url.searchParams.delete('offset')
    const response = await route.fetch({ url: url.href })
    const headers = response.headers()
    if (!second) headers['x-history-next'] = '20'
    await route.fulfill({ response, headers, json: (await response.json()).filter(e => (e.id === b.id) === second) })
  })
  expect((await api.post(link, { data: { source: other.id } })).status()).toBe(404)
  expect((await request.post(link, { data: { source: b.id } })).status()).toBe(404)
  expect((await api.post(link, { data: { source: b.id }, headers: { Origin: 'https://outside.invalid' } })).status()).toBe(403)
  await page.goto('/workbench/p/' + id)
  await page.getByRole('button', { name: '打开助手' }).click()
  const draft = page.getByLabel('向助手提问')
  await draft.fill('保留 A 的草稿')
  await page.getByText('关联历史会话', { exact: true }).click()
  await page.getByRole('button', { name: '较早会话' }).click({ timeout: 5000 })
  await page.getByRole('button', { name: '关联 ' + b.question, exact: true }).click({ timeout: 5000 })
  const linked = page.getByRole('region', { name: '关联的历史讨论' })
  await expect(linked).toContainText(b.question)
  await expect(linked).toContainText('6 次')
  await expect(linked).toContainText('V1')
  await expect(page.getByRole('heading', { name: a.question })).toBeVisible()
  await expect(draft).toHaveValue('保留 A 的草稿')
  await page.screenshot({ path: info.outputPath('linked-source.png') })
  await page.reload()
  await expect(linked).toContainText(b.question)
  const follow = await post(api, root + '/questions', { question: '几次？', conversationId: a.id })
  expect(follow.previousId).toBe(a.id)
  expect((await (await api.get(path + follow.id + '/reference')).json()).id).toBe(b.id)
  expect((await api.delete(path + b.id)).ok()).toBeTruthy()
  await expect(linked).toHaveCount(0, { timeout: 10000 })
  expect((await api.get(link)).status()).toBe(204)
  expect((await api.get(path + a.id)).ok()).toBeTruthy()
  expect((await api.get(a.citations[0].href)).ok()).toBeTruthy()
  expect((await api.get(root + '/documents/' + file.id + '/versions/1')).ok()).toBeTruthy()
})

test('个人助手关联只读所选历史版本，来源版本失效即收起，解除不删原会话', async ({ page, request }) => {
  test.setTimeout(80000)
  const api = page.request
  await register(api)
  async function upload(name, text, number = 1, manual = '') {
    const response = await api.post('/api/manuals' + (manual ? '/' + manual + '/versions' : ''), {
      multipart: { file: { name, mimeType: 'text/markdown', buffer: Buffer.from(text) } },
    })
    expect(response.status()).toBe(201)
    const { id } = await response.json()
    await expect.poll(async () => (await (await api.get('/api/manuals/' + id)).json()).latestAvailableVersion?.number).toBe(number)
    return id
  }
  const retries = await upload('原文.md', '支付回调最多重试 3 次。')
  const limit = await upload('附录.md', '支付回调延迟后通知。')
  const root = '/api/conversations/'
  async function ask(question, manualIds) {
    expect((await api.post('/api/questions', { data: { question, manualIds } })).ok()).toBeTruthy()
    return (await (await api.get('/api/conversations')).json()).find(entry => entry.question === question)
  }
  const b = await ask('此前支付回调重试几次？', [retries, limit])
  const a = await ask('当前支付回调重试几次？', [retries])
  await register(request)
  const reference = root + a.id + '/reference'
  expect((await request.post(reference, { data: { source: b.id } })).status()).toBe(404)
  await page.goto('/workbench/')
  await page.getByRole('button', { name: '打开助手' }).click()
  const picker = page.getByText('关联历史会话', { exact: true })
  await picker.click()
  await page.getByRole('button', { name: a.question, exact: true }).click()
  await expect(page.getByRole('heading', { name: a.question })).toBeVisible()
  await picker.click()
  await page.getByRole('button', { name: '关联 ' + b.question, exact: true }).click({ timeout: 5000 })
  const linked = page.getByRole('region', { name: '关联的历史讨论' })
  await expect(linked).toContainText('附录.md V1')
  await expect(linked).toContainText('最多重试 3 次')
  expect((await request.get(reference)).status()).toBe(404)
  expect((await request.delete(reference)).status()).toBe(404)
  expect((await api.post('/api/questions', { data: {
    question: '后续支付回调重试几次？', conversationId: b.id, manualIds: [retries],
  } })).ok()).toBeTruthy()
  expect((await (await api.get(root + b.id)).json())).toHaveLength(2)
  expect((await (await api.get(reference)).json()).turns).toHaveLength(1)
  await upload('附录二.md', '变更通知。', 2, limit)
  expect((await api.delete('/api/manuals/' + limit + '/versions/1')).ok()).toBeTruthy()
  await expect(linked).toHaveCount(0, { timeout: 10000 })
  expect((await api.get(root + a.id + '/reference')).ok()).toBeFalsy()
  await page.getByRole('button', { name: '解除关联' }).click()
  await expect.poll(async () => (await api.get(root + a.id + '/reference')).status()).toBe(204)
  expect((await api.get(root + b.id)).ok()).toBeTruthy()
  const c = await ask('更新支付回调重试几次？', [retries])
  const associate = async () => (await api.post(reference, { data: { source: c.id } })).status()
  expect((await Promise.all([associate(), associate()])).sort()).toEqual([204, 409])
  expect((await api.delete(root + c.id)).status()).toBe(204)
  expect((await api.get(reference)).status()).toBe(204)
  await expect(page.getByRole('heading', { name: a.question })).toBeVisible()
})

test('关联并发写入只接受一次，来源仓库失权后收起标题与引用，独立共享版本仍可读', async ({ page }) => {
  test.setTimeout(90000)
  const api = page.request
  await register(api)
  const { id } = await post(api, '/api/projects', { name: '核权' })
  const root = '/api/projects/' + id
  await post(api, '/api/gitlab/token', { token: 'pat-970' })
  await post(api, root + '/repositories', { repositoryIds: [31] })
  const b = await post(api, root + '/questions', {
    question: 'team/frontend !12 生产环境失败后最多重试几次？', scope: { repositoryId: 31 },
  })
  const file = await post(api, root + '/documents', { filename: '范围.md', text: '正式环境支付失败后最多重试 6 次。' })
  const a = await post(api, root + '/questions', {
    question: '正式环境支付失败后最多重试几次？', scope: { repositoryId: 0, pages: [{ document: file.id, version: 1 }] },
  })
  const link = root + '/conversations/' + a.id + '/reference'
  const associate = async () => (await api.post(link, { data: { source: b.id } })).status()
  expect((await Promise.all([associate(), associate()])).sort()).toEqual([204, 409])
  await page.goto('/workbench/p/' + id)
  await page.getByRole('button', { name: '打开助手' }).click()
  const panel = page.getByRole('region', { name: '项目助手' })
  const linked = panel.getByRole('region', { name: '关联的历史讨论' })
  await expect(linked).toContainText('5 次')
  await linked.getByRole('button').first().click()
  const original = page.getByRole('dialog', { name: '原文及批准记录' })
  await expect(original).toContainText('5 次')
  const revoke = 'http://127.0.0.1:18173/source-state?user=970&repo=31&mode=revoke'
  expect((await api.post(revoke)).ok()).toBeTruthy()
  try {
    const denied = await api.get(link)
    expect(denied.ok()).toBeFalsy()
    expect(await denied.text()).toBe('')
    expect(denied.headers()['x-history-link-version']).toBeTruthy()
    expect(denied.headers()['x-history-link-version']).not.toBe(b.id)
    await expect(original).toHaveCount(0, { timeout: 13000 })
    await expect(linked).toHaveCount(0)
    await expect(panel).not.toContainText('team/frontend')
    await expect(panel).not.toContainText('5 次')
    await expect(panel).toContainText('6 次')
    await panel.getByRole('button', { name: '解除关联', exact: true }).click()
    await expect.poll(async () => (await api.get(link)).status()).toBe(204)
    expect((await api.get(a.citations[0].href)).ok()).toBeTruthy()
    expect((await api.get(root + '/documents/' + file.id + '/versions/1')).ok()).toBeTruthy()
  } finally { await api.delete(revoke) }
})

async function delayedUnlink(page, path, link, a, b, c) {
  const api = page.request
  const other = await page.context().newPage()
  const attach = source => api.post(link, { data: { source: source.id } })
  expect((await attach(b)).status()).toBe(204)
  const linked = tab => tab.getByRole('region', { name: '关联的历史讨论' })
  for (const tab of [page, other]) {
    await tab.goto(path)
    await tab.getByRole('button', { name: '打开助手' }).click()
    if (path === '/workbench/') {
      await tab.getByText('关联历史会话', { exact: true }).click()
      await tab.getByRole('button', { name: a.question, exact: true }).click()
    }
    await expect(linked(tab)).toContainText(b.question)
  }

  // Hold the second tab's request so its read of B cannot race a polling refresh.
  let resume
  const released = new Promise(resolve => { resume = resolve })
  await other.route('**' + link, async route => {
    if (route.request().method() === 'DELETE') await released
    await route.continue()
  })
  const unlink = tab => tab.getByRole('button', { name: '解除关联', exact: true }).click()
  const removing = request => request.url().endsWith(link) && request.method() === 'DELETE'
  const sent = other.waitForRequest(removing)
  const stale = other.waitForResponse(response => removing(response.request()))
  try {
    await unlink(other)
    await sent
    await unlink(page)
    await expect(linked(page)).toHaveCount(0)
    expect((await attach(c)).status()).toBe(204)
  } finally { resume() }
  expect((await stale).status()).toBe(412)
  await expect(other.getByText(/关联已变化/)).toBeVisible()
  await expect(linked(other)).toContainText(c.question)
  expect((await api.delete(link)).status()).toBe(412)
  expect((await (await api.get(link)).json()).id).toBe(c.id)
}

test('项目双标签解除旧 B 时不得删除新关联 C', async ({ page }) => {
  test.setTimeout(80000)
  const api = page.request
  await register(api)
  const { id } = await post(api, '/api/projects', { name: '项目关联' })
  const root = '/api/projects/' + id
  const doc = await post(api, root + '/documents', { filename: '规则.md', text: '正式环境支付失败后最多重试 6 次。' })
  const ask = name => post(api, root + '/questions', { question: name + '正式环境支付失败后最多重试几次？',
    scope: { repositoryId: 0, pages: [{ document: doc.id, version: 1 }] } })
  const b = await ask('历史')
  const c = await ask('更新')
  const a = await ask('当前')
  await delayedUnlink(page, '/workbench/p/' + id, root + '/conversations/' + a.id + '/reference', a, b, c)
})

test('个人双标签解除旧 B 时不得删除新关联 C', async ({ page }) => {
  test.setTimeout(80000)
  const api = page.request
  await register(api)
  const upload = await api.post('/api/manuals', { multipart: { file: {
    name: '回调.md', mimeType: 'text/markdown', buffer: Buffer.from('支付回调最多重试 3 次。'),
  } } })
  const { id } = await upload.json()
  await expect.poll(async () => (await (await api.get('/api/manuals/' + id)).json()).latestAvailableVersion?.number).toBe(1)
  for (const name of ['历史', '更新', '当前'])
    expect((await api.post('/api/questions', { data: { question: name + '支付回调重试几次？', manualIds: [id] } })).ok()).toBeTruthy()
  const [a, c, b] = await (await api.get('/api/conversations')).json()
  await delayedUnlink(page, '/workbench/', '/api/conversations/' + a.id + '/reference', a, b, c)
})

for (const [method, user] of [['POST', 973], ['GET', 974]]) {
  test('历史关联 ' + method + ' 在另一设备解绑期间丢弃旧授权结果', async ({ page, request }) => {
    const api = page.request
    const { account } = await register(api)
    await post(request, '/api/account-session', { account, password: 'synthetic-only' })
    const root = '/api/projects/' + (await post(api, '/api/projects', { name: '切换授权' })).id
    await post(api, '/api/gitlab/token', { token: 'pat-' + user })
    await post(api, root + '/repositories', { repositoryIds: [31, 32] })
    const b = await post(api, root + '/questions', {
      question: 'team/frontend !12 生产环境失败后最多重试几次？', scope: { repositoryId: 31 },
    })
    expect(b.citations.length).toBeGreaterThan(0)
    const file = await post(api, root + '/documents', { filename: '共享.md', text: '正式环境支付失败后最多重试 6 次。' })
    const a = await post(api, root + '/questions', {
      question: '正式环境支付失败后最多重试几次？', scope: { repositoryId: 0, pages: [{ document: file.id, version: 1 }] },
    })
    const link = root + '/conversations/' + a.id + '/reference'
    const attach = () => api.post(link, { data: { source: b.id } })
    if (method === 'GET') expect((await attach()).status()).toBe(204)
    // Hold the title check on repository 32 after reading the selected repository 31.
    const gate = 'http://127.0.0.1:18173/hold-repository?key=' + user + '/32'
    await api.put(gate)
    const pending = method === 'GET' ? api.get(link) : attach()
    try {
      await expect.poll(async () => (await (await api.get(gate)).json()).reading).toBe(true)
      expect((await request.delete('/api/gitlab')).ok()).toBeTruthy()
    } finally { await api.delete(gate) }
    const response = await pending
    expect.soft(response.status()).toBe(409)
    expect.soft(await response.text()).not.toMatch(/team\/frontend|次|citations/)
    if (method === 'POST') expect((await api.get(link)).status()).toBe(204)
  })
}
