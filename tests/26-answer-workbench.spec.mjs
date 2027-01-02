import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'

async function post(api, url, data) {
  const result = await api.post(url, { data })
  expect(result.status(), await result.text()).toBe(200)
  return result.json()
}

async function project(api) {
  await post(api, '/api/accounts', { account: 'answer-' + randomUUID(), password: 'synthetic-only' })
  const { id } = await post(api, '/api/projects', { name: '核对支付版本' })
  return '/api/projects/' + id
}

test('连续提问按实际请求顺序恢复，查询过去版本不改变排列', async ({ request }) => {
  const root = await project(request)
  const ids = []
  for (let i = 0; i < 8; i++) {
    const chat = await post(request, root + '/questions', {
      question: '第 ' + i + ' 次查证', scope: { repositoryId: 0 }, asOf: i % 2 ? '2008-01-01' : '2020-01-01',
    })
    ids.unshift(chat.id)
  }
  const history = await request.get(root + '/conversations?history=true')
  expect((await history.json()).map(item => item.id)).toEqual(ids)
})

async function decisions(api) {
  const root = await project(api)
  const link = await post(api, root + '/repository', { repository: 'team/collab' })
  await post(api, root + '/connection', { token: 'full-' + randomUUID() })
  for (const [iid, day] of [[1, '02'], [3, '11'], [4, '19']]) {
    const event = { object_kind: 'merge_request', project: { id: 12, path_with_namespace: 'team/collab' },
      user: { username: 'lead' }, object_attributes: { iid, action: 'approved',
        actioned_at: '2026-03-' + day + 'T08:00:00Z', last_commit: { id: String(iid).repeat(40) } } }
    expect((await api.post(root + '/gitlab-events', { data: event, headers: { 'X-Gitlab-Token': link.hookSecret } })).ok()).toBe(true)
  }
  return root
}

async function open(page, root, question) {
  await page.goto('/workbench/p/' + root.split('/').at(-1) + '?view=history')
  await page.getByRole('region', { name: '项目问答历史' }).getByRole('button', { name: question, exact: true }).click()
  return page.getByRole('article', { name: '当前会话' }).first()
}

test('Q54 按查询日区分历史、最新批准、提交和实际部署，不把文档版本当成实现', async ({ page }, info) => {
  const api = page.request
  const root = await decisions(api)
  const question = '正式环境扣款失败能再试几次？'
  const chat = await post(api, root + '/questions', { question, asOf: '2026-03-20', scope: { branch: 'maintenance' } })
  expect(chat.answer).toContain('替代旧决定')
  const result = await open(page, root, question)
  const facts = result.getByRole('region', { name: '版本核对' })
  await expect(facts).toContainText(/历史决定.*2026-03-02.*3 次/s)
  await expect(facts).toContainText(/最新获批需求.*2026-03-19.*4 次/s)
  await expect(facts).toContainText(/当前代码.*2026-03-18.*44444444.*实现未知/s)
  await expect(facts).toContainText(/实际部署.*未知/s)
  await expect(result).toContainText('发布后生效')
  await result.screenshot({ path: info.outputPath('decision.png') })
})

test('严格选材定位旧版段落和偏移，撤销时收回已打开的原文与清单', async ({ page }, info) => {
  const api = page.request
  const root = await project(api)
  const filename = '支付说明.md'
  const { id } = await post(api, root + '/documents', { filename, text: '# 规则\n\n支付失败后重试 3 次。' })
  await post(api, root + '/documents/' + id + '/versions', { filename, text: '支付失败后重试 99 次。' })
  const question = '支付失败后重试几次？'
  const chat = await post(api, root + '/questions/selected', {
    question, scope: { mode: 'strict', references: [{ document: id, version: 1 }] },
  })
  expect(chat.citations[0].sha).toBe('v1')
  const result = await open(page, root, question)
  await expect(result).not.toContainText('99 次')
  const toggle = result.getByText(/实际引用 · 1/)
  await toggle.click()
  await expect(result.getByRole('list', { name: '证据清单' })).toBeHidden()
  await toggle.click()
  await expect(result.getByRole('list', { name: '证据清单' })).toContainText('支付失败后重试 3 次。')
  await result.getByRole('button', { name: /支付说明.md · v1/ }).click()
  const dialog = page.getByRole('dialog', { name: '原文及批准记录' })
  await expect(dialog).toContainText(/第 2 段.*原文偏移 \[6, 18\)/s)
  await expect(dialog).toContainText('规则')
  await expect(dialog.getByRole('blockquote')).toHaveText('支付失败后重试 3 次。')
  await page.screenshot({ path: info.outputPath('paragraph.png') })
  expect((await api.delete(root + '/documents/' + id, { headers: { 'X-Confirm-Version': '2' } })).status()).toBe(204)
  expect((await api.get(chat.citations[0].href)).status()).toBe(404)
  await expect(page.locator('body')).not.toContainText('支付失败后重试 3 次。', { timeout: 14000 })
})

test('新增失败证据使当前摘要与正文同时标明冲突，原报告保留历史结论', async ({ page }, info) => {
  const api = page.request
  const root = await project(api)
  const repo = 'delivery/answers-' + randomUUID()
  await post(api, root + '/repository', { repository: repo })
  await post(api, root + '/connection', { token: 'full-' + repo })
  const set = stage => api.post('http://127.0.0.1:18173/delivery-stage', { params: { repo, stage } })
  expect((await set('passed')).ok()).toBe(true)
  const task = await post(api, root + '/tasks', { issue: 17, mr: 8, environment: 'production' })
  const snapshot = task.snapshots.at(-1)
  expect(snapshot.items[0].test).toBe('通过')
  expect((await set('failed')).ok()).toBe(true)
  const question = '是否已经部署到生产环境？'
  const chat = await post(api, root + '/questions', { question, scope: { mr: 8 } })
  expect(chat.reports[0].checks[0]).toMatchObject({ test: '结果矛盾', todo: expect.stringContaining('复测') })
  expect(chat.answer).toContain('新增测试与报告结果矛盾')
  expect(chat.answer).toContain('历史报告 V' + snapshot.revision + ' · ' + snapshot.at + ' · 通过')
  const result = await open(page, root, question)
  await expect(result).toContainText('冲突 · 测试结果矛盾')
  await expect(result).not.toContainText('测试通过')
  await result.getByText(/展开交付证据/).click()
  await expect(result.getByRole('table')).toContainText('结果矛盾')
  await result.screenshot({ path: info.outputPath('release-conflict.png') })
  const old = await post(api, root + '/questions/tools/delivery', { task: task.id, revision: snapshot.revision })
  expect(old.items[0].test).toBe('通过')
})

test('上线回答分列实际部署、失败测试与原因，保留报告版本和原始代码', async ({ page }, info) => {
  const api = page.request
  const root = await project(api)
  const repo = 'delivery/answers-' + randomUUID()
  await post(api, root + '/repository', { repository: repo })
  await post(api, root + '/connection', { token: 'full-' + repo })
  const set = stage => api.post('http://127.0.0.1:18173/delivery-stage', { params: { repo, stage } })
  expect((await set('failed')).ok()).toBe(true)
  const task = await post(api, root + '/tasks', { issue: 17, mr: 8, environment: 'production' })
  const question = '上线了吗？'
  const chat = await post(api, root + '/questions', { question, scope: { mr: 8, issue: 17 } })
  expect(chat.answer).toContain('修复并复测')
  const result = await open(page, root, question)
  await expect(result).toContainText('已上线')
  await expect(result).toContainText('测试失败')
  await result.getByText(/展开交付证据/).click({ timeout: 5000 })
  const report = result.getByRole('region', { name: '交付证据' })
  await expect(report).toContainText(task.snapshots.at(-1).at)
  await expect(report).toContainText('c'.repeat(40))
  await expect(report.getByRole('table')).toContainText(/生产环境失败后最多重试 5 次。.*失败.*修复并复测/s)
  await expect(report.getByRole('link', { name: /部署 #3/ })).toHaveAttribute('href', /deployments\/3$/)
  await expect(report.getByRole('link', { name: /return retries/ })).toHaveAttribute('href', /blob\/c{40}\/payments\/Retry.java/)
  await report.screenshot({ path: info.outputPath('failed.png') })
  expect((await (await api.get(root + '/tasks/' + task.id)).json()).read).toBe(false)
})

test('分支冲突在所有表述中保留，版本差异可追至同一 GitLab 对象和提交', async ({ page }, info) => {
  const root = await decisions(page.request)
  const question = '正式环境扣款失败能再试几次？'
  await post(page.request, root + '/questions', { question, asOf: '2026-03-12' })
  const result = await open(page, root, question)
  await expect(result).toContainText('冲突')
  for (const mode of ['解释', '举例', '简化', '对比版本']) {
    await result.getByRole('button', { name: mode, exact: true }).click({ timeout: 5000 })
    await expect(result).toContainText('发布后生效')
    await expect(result).toContainText('无法确定替代关系')
    await expect(result).toContainText('3 次')
    await expect(result).toContainText('7 次')
    await expect(result).not.toContainText('4 次')
  }
  const diff = result.getByRole('table', { name: '版本差异' })
  await expect(diff).toContainText(/maintenance.*3 次/s)
  await expect(diff).toContainText(/next.*7 次/s)
  await result.getByRole('button', { name: /production.md/ }).first().click()
  const dialog = page.getByRole('dialog', { name: '原文及批准记录' })
  await expect(dialog).toContainText(/team\/collab.*MR !1/s)
  await expect(dialog.getByRole('link', { name: '在 GitLab 打开该提交原文' }))
    .toHaveAttribute('href', /team\/collab\/-\/blob\/1{40}\/rules\/production.md#L3$/)
  await dialog.screenshot({ path: info.outputPath('gitlab.png') })
})
