import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, test, vi } from 'vitest'
import { App } from '@/app/App'

const project = { id: '710a4b62-b227-43d6-a89a-746b3cac1d7e', name: '支付', creator: 'owner', accepted: true }
const task = {
  projectId: project.id, taskId: 'db93b4e5-d028-49c1-90cd-94e5fe0049c0', owner: 'owner',
  state: 'IN_PROGRESS', reason: '等待核对', nextAction: '核对交付依据', at: '2026-12-23T05:00:00Z',
}
const facts = {
  asOf: task.at, factsRevision: 'r1',
  sections: { tasks: { coverage: 'complete', items: [task] }, evidence: { coverage: 'unknown', items: [] } },
}
const root = '/api/workbench/projects/' + project.id + '/tasks/' + task.taskId
const versions = [
  { repositoryId: 31, mr: 12, sha: 'a'.repeat(40) },
  { repositoryId: 21, mr: 12, sha: 'b'.repeat(40) },
]
const report = {
  id: task.taskId, owner: task.owner, status: task.state, versionStatus: '清单已锁定',
  canRead: true, responsibilityVersion: 1, read: false, history: [],
  target: { repository: 'team/docs', issue: 12 },
  snapshots: [{
    revision: 3, environment: 'test', configuration: 'blue', versions, at: task.at,
    release: [], deployment: [], verified: false, items: [{
      scenario: '支付超时重试', approval: '已获批', implementation: '已实现', test: '待测试',
      integrationTest: '待测试', todo: '补充联调测试证据', evidence: [],
      merges: versions.map((v, i) => ({ ...v, repository: i ? 'team/pay' : 'team/frontend',
        test: '通过', implementation: '已实现', review: '已获批', evidence: [], suggestions: [], discussions: [] })),
    }],
  }],
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function openWorkbench(command: (url: string, options: RequestInit) => Response, onSummary?: () => void) {
  history.replaceState(null, '', '/workbench/')
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
    if (url === '/api/account-session') return Response.json({ account: 'owner', generation: 'g1' })
    if (new Headers(options.headers).get('X-Session-Generation') !== 'g1') return new Response(null, { status: 409 })
    if (url === '/api/projects') return Response.json([project])
    if (url === '/api/workbench/recent') return Response.json(options.method === 'POST' ? { key: 'visit' } : [])
    if (!options.method && url === '/api/workbench/preferences') return Response.json({ theme: '跟随系统' })
    if (!options.method && url === '/api/workbench/follows') return Response.json([])
    if (!options.method && url.startsWith('/api/workbench/notifications?'))
      return Response.json({ items: [], unread: 0, nextCursor: null })
    if (url === root + '/summary') {
      onSummary?.()
      return Response.json({ ...facts, accessRevision: 'summary-1' })
    }
    if (url === root + '/summary/access') return Response.json({ accessRevision: 'summary-1' })
    if (url === '/api/workbench/overview') return Response.json(facts)
    if (!options.method && (url.startsWith('/api/workbench/activity?') || url.startsWith('/api/workbench/todos?')))
      return Response.json({ items: [] })
    return command(url, options)
  })
  render(<App />)
  return userEvent.setup()
}

test('主动打开独立完整报告不记已读，区分单仓与联调并返回原摘要焦点', async () => {
  const calls: string[] = []
  const user = openWorkbench((url, options) => {
    calls.push(options.method + ' ' + url)
    return Response.json(report)
  })
  await user.click(await screen.findByRole('button', { name: '查看摘要' }))
  const trigger = await screen.findByRole('button', { name: '查看完整报告' })
  expect(calls).toEqual([])
  trigger.focus()
  await user.keyboard('{Enter}')
  expect(await screen.findByRole('dialog', { name: '完整报告' })).toHaveTextContent('支付超时重试')
  expect(screen.getByText(/联调未知/)).toBeVisible()
  expect(screen.getAllByText(/单仓测试通过/)).toHaveLength(2)
  expect(screen.getByText('部署未知')).toBeVisible()
  expect(calls).toEqual(['POST ' + root + '/report'])
  await user.keyboard('{Escape}')
  await waitFor(() => expect(trigger).toHaveFocus())
})

test('仅读取当前修订的精确版本组合，过期后丢弃旧证据', async () => {
  let body: unknown
  const user = openWorkbench((url, options) => {
    if (url.endsWith('/read')) {
      body = JSON.parse(String(options.body))
      return new Response(null, { status: 409 })
    }
    return Response.json(report)
  })
  await user.click(await screen.findByRole('button', { name: '查看摘要' }))
  await user.click(await screen.findByRole('button', { name: '查看完整报告' }))
  await user.click(await screen.findByRole('button', { name: '我已阅读最新完整报告' }))
  expect(body).toEqual({ revision: 3, responsibilityVersion: 1, versions })
  expect(await screen.findByRole('alert')).toHaveTextContent('重新核对')
  expect(screen.queryByText('支付超时重试')).toBeNull()
})

test('后台访问凭据失效后隐藏已打开的受限原文且不自动重开', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  let opens = 0
  try {
    const user = openWorkbench((url) => {
      if (url.endsWith('/access')) return new Response(null, { status: 403 })
      opens++
      return Response.json(report, { headers: { 'X-Report-Access': 'coverage-1' } })
    })
    await user.click(await screen.findByRole('button', { name: '查看摘要' }))
    await user.click(await screen.findByRole('button', { name: '查看完整报告' }))
    expect(await screen.findByText('支付超时重试')).toBeVisible()
    await act(async () => { await vi.advanceTimersByTimeAsync(6000) })
    await waitFor(() => expect(screen.queryByText('支付超时重试')).toBeNull())
    expect(screen.queryByRole('button', { name: '我已阅读最新完整报告' })).toBeNull()
    expect(opens).toBe(1)
  } finally { vi.useRealTimers() }
})

test('同一需求点同时显示失败、审批和实现缺口，优先显示明确的失败', async () => {
  const original = report.snapshots[0]
  const row = original.items[0]
  const response = {
    ...report, canRead: false,
    snapshots: [{ ...original, items: [{
      ...row, approval: '等待批准', implementation: '缺口', integrationTest: '失败',
      todo: '等待批准、联调失败，修复并复测',
    }] }],
  }
  const user = openWorkbench(() => Response.json(response))
  await user.click(await screen.findByRole('button', { name: '查看摘要' }))
  await user.click(await screen.findByRole('button', { name: '查看完整报告' }))
  const reasons = await screen.findByRole('list', { name: '当前可见的核对原因' })
  expect(reasons.firstElementChild).toHaveTextContent('联调失败')
  expect(reasons).toHaveTextContent('实现缺口')
  expect(reasons).toHaveTextContent('等待批准')
  expect(screen.queryByRole('button', { name: '我已阅读最新完整报告' })).toBeNull()
})

test('二次确认展示多仓完整版本，过期后隐藏确认与旧证据', async () => {
  let submitted: unknown
  const user = openWorkbench((url, options) => {
    if (url.endsWith('/complete')) {
      submitted = JSON.parse(String(options.body))
      return new Response(null, { status: 409 })
    }
    return Response.json({ ...report, canRead: false, read: true, canComplete: true,
      snapshots: [{ ...report.snapshots[0], verified: true }] })
  })
  await user.click(await screen.findByRole('button', { name: '查看摘要' }))
  await user.click(await screen.findByRole('button', { name: '查看完整报告' }))
  await user.click(await screen.findByRole('button', { name: '正式确认完成' }))
  const dialog = screen.getByRole('dialog', { name: '确认完成交付' })
  for (const version of versions) {
    expect(dialog).toHaveTextContent('仓库 #' + version.repositoryId + ' · MR !12')
    expect(dialog).toHaveTextContent(version.sha)
  }
  expect(submitted).toBeUndefined()
  await user.click(screen.getByRole('button', { name: '确认完成' }))
  expect(submitted).toEqual({ revision: 3, responsibilityVersion: 1, versions })
  expect(await screen.findByRole('alert')).toHaveTextContent('重新阅读并确认')
  expect(screen.queryByText('支付超时重试')).toBeNull()
  expect(screen.queryByRole('button', { name: '正式确认完成' })).toBeNull()
})

test('完成后刷新报告再返回，重新读取当前交付摘要', async () => {
  let completed = false
  let reads = 0
  const user = openWorkbench(url => {
    if (url.endsWith('/complete')) completed = true
    return Response.json({ ...report, status: completed ? 'COMPLETED' : 'IN_PROGRESS',
      canRead: false, read: true, canComplete: !completed, snapshots: [{ ...report.snapshots[0], verified: true }] })
  }, () => reads++)
  await user.click(await screen.findByRole('button', { name: '查看摘要' }))
  await user.click(await screen.findByRole('button', { name: '查看完整报告' }))
  await user.click(await screen.findByRole('button', { name: '正式确认完成' }))
  await user.click(screen.getByRole('button', { name: '确认完成' }))
  await screen.findByText(/已确认交付 · 负责人/)
  await user.click(screen.getByRole('button', { name: '刷新报告' }))
  await screen.findByText(/已确认交付 · 负责人/)
  const before = reads
  await user.click(screen.getByRole('button', { name: '返回摘要' }))
  await waitFor(() => expect(reads).toBeGreaterThan(before))
})
