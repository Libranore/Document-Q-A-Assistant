import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'

async function post(api, url, data = {}) {
  const response = await api.post(url, { data })
  expect(response.status(), await response.text()).toBe(200)
  return response.json()
}

async function project(api) {
  await post(api, '/api/accounts', { account: 'fusion-' + randomUUID(), password: 'synthetic-only' })
  return '/api/projects/' + (await post(api, '/api/projects', { name: '证据范围' })).id
}

test('业务关联只用当前选定仓库和时点，同号 MR 不合并，解除关联后不命中', async ({ request }) => {
  const root = await project(request)
  // Dedicated fixture identity. The repository management suite revokes its own account.
  await post(request, '/api/gitlab/token', { token: 'pat-924' })
  await post(request, root + '/repositories', { repositoryIds: [21, 31] })
  await post(request, root + '/sync')
  async function find(extra) {
    const response = await request.get(root + '/search', { params: { q: '列出 !12 关联资料', mr: 12, asOf: '2026-04-03', ...extra } })
    expect(response.status()).toBe(200)
    return (await response.json()).hits
  }
  const both = await find({})
  expect([...new Set(both.map(h => h.repositoryId))].sort()).toEqual([21, 31])
  expect(both.every(h => h.ranks.relation > 0 && h.mr === 12)).toBeTruthy()
  const restricted = await find({ source: '21' })
  expect(restricted.length).toBeGreaterThan(0)
  for (const h of restricted) {
    expect(h.repositoryId).toBe(21)
    expect((await request.get(h.href)).status()).toBe(200)
  }
  expect(await find({ branch: 'unrelated-branch' })).toEqual([])
  expect((await request.delete(root + '/repositories/21')).ok()).toBeTruthy()
  expect(await find({ source: '21' })).toEqual([])
  expect((await request.get(restricted[0].href)).status()).toBe(404)
})

test('关系与精确命中去重，冲突版本保留，严格选材和撤回仍以原文为准', async ({ request }) => {
  const root = await project(request)
  const upload = text => post(request, root + '/documents', { filename: '规则.md', text: '# 业务：售后\n' + text })
  const one = await upload('凭发票办理。')
  const two = await upload('无需发票。')
  const search = async () => (await (await request.get(root + '/search', { params: { q: '售后' } })).json()).hits
  const first = await search()
  expect(first).toHaveLength(2)
  for (const item of first) {
    expect(item.ranks.keyword).toBeGreaterThan(0)
    expect(item.ranks.relation).toBeGreaterThan(0)
  }
  const scope = { mode: 'strict', references: [{ document: one.id, version: 1 }] }
  const answer = await post(request, root + '/questions/selected', { question: '售后原文写了什么？', scope })
  expect(answer.answer).toContain('凭发票')
  expect(JSON.stringify(answer)).not.toContain('无需发票')
  const href = first.find(h => h.passage.includes('无需')).href
  expect((await request.delete(root + '/documents/' + two.id, { headers: { 'X-Confirm-Version': '1' } })).status()).toBe(204)
  expect(await search()).toHaveLength(1)
  expect((await request.get(href)).status()).toBe(404)
})
