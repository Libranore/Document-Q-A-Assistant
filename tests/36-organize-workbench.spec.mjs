import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'

async function post(api, path, data) {
  const response = await api.post(path, { data })
  expect(response.status(), await response.text()).toBe(200)
  return response.json()
}
const register = api => post(api, '/api/accounts', { account: 'organize-' + randomUUID(), password: 'synthetic-only' })
const list = async (api, root = '/api') => (await api.get(root + '/conversations' + (root === '/api' ? '' : '?history=true'))).json()
const edit = (api, path, data) => api.post(path + '/organization', { data })

async function personal(api) {
  const response = await api.post('/api/manuals', { multipart: { file: {
    name: '重试.md', mimeType: 'text/markdown', buffer: Buffer.from('支付回调最多重试 3 次。'),
  } } })
  const { id } = await response.json()
  await expect.poll(async () => (await (await api.get('/api/manuals/' + id)).json()).latestAvailableVersion?.number).toBe(1)
  const question = '支付回调最多重试多少次？'
  await api.post('/api/questions', { data: { question, manualIds: [id] } })
  return (await list(api))[0]
}

test('私人收藏按账号隔离，重复和并发修改保护原轮次，删除后不可恢复', async ({ page, request }) => {
  const api = page.request
  await register(api)
  await register(request)
  const entry = await personal(api)
  const path = '/api/conversations/' + entry.id
  const turns = async () => (await api.get(path)).json()
  const before = await turns()
  expect(before).toHaveLength(1)
  const star = { favorite: true, revision: 0 }
  expect((await edit(request, path, star)).status()).toBe(404)
  expect((await edit(api, path, star)).status()).toBe(204)
  expect((await edit(api, path, star)).status()).toBe(204)
  expect(await list(request)).toEqual([])
  expect((await list(api))[0].organization).toMatchObject({ favorite: true, revision: 1 })
  for (const title of [' ', '名'.repeat(121), '甲\n乙'])
    expect((await edit(api, path, { title, revision: 1 })).status()).toBe(400)
  const changes = await Promise.all(['第一次', '第二次'].map(title => edit(api, path, { title, revision: 1 })))
  expect(changes.map(r => r.status()).sort()).toEqual([204, 409])
  const title = changes[0].ok() ? '第一次' : '第二次'
  expect((await list(api))[0].organization).toMatchObject({ title, favorite: true, revision: 2 })
  expect((await edit(api, path, { favorite: false, revision: 2 })).status()).toBe(204)
  expect((await list(api))[0].organization).toMatchObject({ title, favorite: false, revision: 3 })
  expect(await turns()).toEqual(before)
  expect((await api.delete(path)).status()).toBe(204)
  expect(await list(api)).toEqual([])
  expect((await edit(api, path, star)).status()).toBe(404)
})

test('项目会话沿追问链共享收藏，不能跨同名项目、成员或撤权后改名', async ({ page, request }) => {
  const owner = page.request
  await register(owner)
  const { account } = await register(request)
  const create = async () => '/api/projects/' + (await post(owner, '/api/projects', { name: '同名支付' })).id
  const root = await create(), other = await create()
  for (const p of [root, other]) {
    await post(owner, p + '/members', { account })
    await post(request, p + '/accept', {})
  }
  const question = '正式环境支付失败后最多重试几次？'
  const ask = (p, previous) => post(request, p + '/questions', {
    question, scope: { repositoryId: 0 }, conversationId: previous,
  })
  const first = await ask(root)
  const follow = await ask(root, first.id)
  const same = await ask(other)
  const path = root + '/conversations/'
  const change = { title: '  私人名称  ', revision: 0 }
  expect((await edit(owner, path + first.id, change)).status()).toBe(404)
  expect((await edit(request, other + '/conversations/' + first.id, change)).status()).toBe(404)
  expect((await edit(request, path + follow.id, change)).status()).toBe(204)
  expect((await edit(request, path + first.id, { favorite: true, revision: 1 })).status()).toBe(204)
  expect(await list(request, other)).toEqual([{ id: same.id, question }])
  expect(await list(owner, root)).toEqual([])
  const rows = await list(request, root)
  expect(rows).toHaveLength(2)
  for (const row of rows) expect(row).toMatchObject({ question, organization: {
    title: '私人名称', favorite: true, revision: 2, root: first.id,
  } })
  expect((await request.delete(path + first.id)).status()).toBe(200)
  expect(await list(request, root)).toEqual([])
  expect((await edit(request, path + follow.id, change)).status()).toBe(404)
  expect((await owner.delete(other + '/members/' + account)).status()).toBe(200)
  expect((await request.get(other + '/conversations?history=true')).status()).toBe(404)
  expect((await edit(request, other + '/conversations/' + same.id, change)).status()).toBe(404)
})

test('项目问答和助手只检索可读收藏，撤权后打开的名称、关键词和命中数清空', async ({ page, baseURL }, info) => {
  test.setTimeout(60000)
  page.setDefaultTimeout(10000)
  const api = page.request
  await register(api)
  const { id } = await post(api, '/api/projects', { name: '支付查询' })
  const root = '/api/projects/' + id
  await post(api, '/api/gitlab/token', { token: 'pat-9836' })
  await post(api, root + '/repositories', { repositoryIds: [21] })
  const question = 'team/pay !12 正式环境支付失败后最多重试几次？'
  const first = await post(api, root + '/questions', { question, scope: { repositoryId: 21 } })
  const title = '个人核对 team/pay'
  await page.goto('/workbench/p/' + id)
  await page.getByRole('link', { name: '项目问答' }).click()
  const history = page.getByRole('region', { name: '项目问答历史' })
  const button = (name, parent = page) => parent.getByRole('button', { name, exact: true })
  await button('收藏会话', history).click()
  await expect(button('取消收藏', history)).toBeEnabled()
  await button('重命名会话', history).click()
  await page.getByLabel('会话名称').fill(title)
  await button('保存名称').click()
  await button(title, history).click()
  await expect(page.getByRole('heading', { name: question })).toBeVisible()
  await page.reload()
  await button('打开助手').click()
  await page.getByText('关联历史会话', { exact: true }).click()
  await expect(button(title)).toHaveCount(2)
  await button('仅看收藏', history).click()
  const field = history.getByRole('searchbox')
  await field.fill(title)
  await expect(history.getByText('1 个会话')).toBeVisible()
  await page.screenshot({ path: info.outputPath('organized.png') })
  await button('重命名会话', history).click()
  const revoke = new URL('/source-state?user=9836&repo=21&mode=revoke', baseURL)
  revoke.port = baseURL.includes(':19085') ? '19173' : '18173'
  await api.post(revoke.href)
  try {
    await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 15000 })
    await expect(field).toHaveValue('')
    await expect(page.getByText(title)).toHaveCount(0)
    await expect(history.getByText('0 个会话')).toBeVisible()
    const response = await api.get(root + '/conversations?history=true')
    expect(await response.text()).not.toMatch(/team\/pay|个人核对|favorite/)
    expect((await edit(api, root + '/conversations/' + first.id, { revision: 2, favorite: false })).status()).toBe(404)
  } finally { await api.delete(revoke.href) }
})

test('交付问答未显式限制仓库时也随来源撤权清除收藏', async ({ request: api, baseURL }) => {
  test.setTimeout(60000)
  await register(api)
  const repo = 'delivery/organize-' + randomUUID().replaceAll('-', '')
  const root = '/api/projects/' + (await post(api, '/api/projects', { name: '核对' })).id
  await post(api, root + '/repository', { repository: repo })
  await post(api, root + '/connection', { token: 'full-' + repo })
  const fixture = new URL('/delivery-stage', baseURL)
  fixture.port = baseURL.includes(':19085') ? '19173' : '18173'
  expect((await api.post(fixture.href, { params: { repo, stage: 'failed' } })).ok()).toBeTruthy()
  await post(api, root + '/tasks', { issue: 17, mr: 8, environment: 'production' })
  const reply = await post(api, root + '/questions', { question: '上线了吗？', scope: { mr: 8 } })
  expect(reply.deliverySources.length).toBeGreaterThan(0)
  const path = root + '/conversations/' + reply.id
  expect((await edit(api, path, { revision: 0, favorite: true })).status()).toBe(204)
  expect((await list(api, root))[0].organization.favorite).toBe(true)
  expect((await api.delete(root + '/connection')).ok()).toBeTruthy()
  expect(await list(api, root)).toEqual([{ id: reply.id, question: '所选资料不可读' }])
  expect((await edit(api, path, { revision: 1, title: '拒绝写入' })).status()).toBe(404)
})

for (const [user,suffix] of [[9837,'/-/merge_requests/12'],[9838,''],[9839,'.git?ref=main']])
test(suffix ? '本地会话的收藏标题含 GitLab 链接时也要按当前仓库权限隐藏 ' + suffix
  : '本地会话的收藏标题含 GitLab 链接时也要按当前仓库权限隐藏', async ({request: api, baseURL}) => {
  await register(api)
  const root = '/api/projects/' + (await post(api, '/api/projects', {name:'资料'})).id
  await post(api, '/api/gitlab/token', {token:'pat-'+user})
  await post(api, root + '/repositories', {repositoryIds:[21]})
  await post(api, root + '/sync', {})
  const doc = await post(api, root + '/documents', {filename:'指南.md', text:'/v1/foo 请求返回成功。'})
  const reply = await post(api, root + '/questions/selected', {
    question:'/v1/foo', scope:{mode:'strict', references:[{document:doc.id,version:1}]},
  })
  const path = root + '/conversations/' + reply.id
  const title = 'https://gitlab.example/team/pay' + suffix
  expect((await edit(api,path,{revision:0,title:'https://docs.gitlab.com/api/issues/'})).status()).toBe(204)
  expect((await edit(api,path,{revision:1,title})).status()).toBe(204)
  expect((await edit(api,path,{revision:2,favorite:true})).status()).toBe(204)
  expect((await list(api,root))[0].organization).toMatchObject({title,favorite:true})
  const linked = await post(api,root+'/questions/selected',{
    question:title, scope:{mode:'strict',references:[{document:doc.id,version:1}]},
  })
  const detail = root+'/conversations/'+linked.id
  expect((await (await api.get(detail)).json()).question).toBe(title)
  const revoke = new URL('/source-state?user='+user+'&repo=21&mode=revoke',baseURL)
  revoke.port = baseURL.includes(':19085') ? '19173' : '18173'
  await api.post(revoke.href)
  try {
    const rows = await list(api,root)
    expect(rows).toEqual([{id:linked.id,question:'所选资料不可读'},{id:reply.id,question:'/v1/foo'}])
    const reopened = await api.get(detail)
    expect((await reopened.json()).question).toBe('所选资料不可读')
    expect(await reopened.text()).not.toContain('team/pay')
    expect((await edit(api,path,{revision:3,favorite:false})).status()).toBe(404)
  } finally { await api.delete(revoke.href) }
})
