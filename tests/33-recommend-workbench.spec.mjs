import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'

const url = '/api/workbench/recommendations'
async function post(api, path, data) {
  const response = await api.post(path, { data })
  expect(response.status(), await response.text()).toBe(200)
  return response.json()
}
async function setup(api) {
  await post(api, '/api/accounts', { account: 'recommend-' + randomUUID(), password: 'only-for-test' })
  const project = (await post(api, '/api/projects', { name: '支付验收' })).id
  const root = '/api/projects/' + project
  const { id } = await post(api, root + '/documents', { filename: '支付.md', text: '正式环境支付失败后最多重试 3 次。' })
  await post(api, root + '/documents/' + id + '/versions', { filename: '支付修订.md', text: '正式环境支付失败后最多重试 4 次。' })
  return { root, project, page: { document: id, version: 1 } }
}

test('推荐继承严格轮次，不泄露范围外的版本，撤回后停止', async ({ request: api }) => {
  const { root, project, page } = await setup(api)
  const scope = { mode: 'strict', references: [page] }
  const first = await post(api, root + '/questions/selected', { question: '正式环境支付失败后最多重试几次？', scope })
  const data = { project, conversationId: first.id }
  const result = await post(api, url, data)
  expect(result.items).toEqual([{ item: page, group: '直接相关', label: '支付.md · V1', reason: expect.stringContaining('已选') }])
  expect(JSON.stringify(result)).not.toContain('支付修订')
  const rejected = async body => (await api.post(url, { data: body })).status()
  expect(await rejected({ project, scope: { mode: 'strict', references: [] } })).toBe(400)
  expect(await rejected({ ...data, scope: { mode: 'strict', references: [{ ...page, version: 2 }] } })).toBe(400)
  expect(await rejected({ ...data, conversationId: randomUUID() })).toBe(404)
  expect((await api.delete(root + '/documents/' + page.document, { headers: { 'X-Confirm-Version': '2' } })).status()).toBe(204)
  expect(await rejected(data)).toBe(404)
})

test('当前页面只推荐可读版本，优先模式标出版本差异且不自动采纳', async ({ request: api }) => {
  const { project, root, page } = await setup(api)
  const data = { project, page }
  const { items } = await post(api, url, data)
  expect(items).toEqual(expect.arrayContaining([
    expect.objectContaining({ item: page, reason: expect.stringContaining('当前页面') }),
    expect.objectContaining({ group: '冲突', label: '支付修订.md · V2', reason: expect.stringContaining('版本') }),
  ]))
  const priority = await post(api, url, { project, scope: { mode: 'prefer', references: [page] } })
  expect(priority.items.find(entry => entry.label === '支付修订.md · V2').group).toBe('冲突')
  expect(await (await api.get(root + '/conversations?history=true')).json()).toEqual([])
  const other = (await post(api, '/api/projects', { name: '另一个项目' })).id
  expect((await api.post(url, { data: { project: other, page } })).status()).toBe(404)
})

test('推荐故障可手动浏览，未提交草稿不出浏览器', async ({ page }) => {
  const { project } = await setup(page.request)
  const sent = []
  await page.route('**/api/workbench/recommendations', route => {
    sent.push(route.request().postDataJSON())
    return route.fulfill({ status: 503 })
  })
  await page.goto('/workbench/p/' + project + '?view=history')
  await page.getByLabel('你的问题').fill('保密草稿 支付')
  await page.getByText('选择参考资料', { exact: true }).click()
  await expect(page.getByText(/推荐暂不可用/)).toBeVisible()
  expect(sent).toEqual([{ project }])
  await page.getByRole('button', { name: '浏览', exact: true }).click()
  await page.getByLabel('支付.md · V1').check()
  await expect(page.getByText(/已选 1 项/)).toBeVisible()
})

test('严格推荐在撤回后清空勾选和标题，不自动查全目录', async ({ page }, info) => {
  const { root, project, page: source } = await setup(page.request)
  await page.goto('/workbench/p/' + project + '?view=history')
  const toggle = page.getByText('选择参考资料', { exact: true })
  await toggle.click()
  await page.getByRole('checkbox', { name: '支付修订.md · V2' }).check()
  await page.getByLabel('仅使用所选资料').check()
  await expect(page.getByText('已选资料，已核对指定版本')).toBeVisible()
  await page.screenshot({ path: info.outputPath('recommend.png') })
  await toggle.click()
  const outside = []
  page.on('request', req => {
    if (req.url().endsWith(root + '/documents') || req.url().endsWith(root + '/materials')) outside.push(req.url())
  })
  expect((await page.request.delete(root + '/documents/' + source.document, { headers: { 'X-Confirm-Version': '2' } })).status()).toBe(204)
  await toggle.click()
  await expect(page.getByText(/所选资料已失效/)).toBeVisible()
  await expect(page.getByText(/已选 0 项/)).toBeVisible()
  await expect(page.getByText(/支付修订.md/)).toHaveCount(0)
  expect(outside).toEqual([])
})
