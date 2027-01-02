import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, test, vi } from 'vitest'
import { App } from '@/app/App'

const session = { account: 'reader', generation: 'login-1' }
const project = { id: '3023655f-a2ca-4f0b-abca-c3c070b2a401', name: '支付中心', creator: 'owner', accepted: true }
const task = {
  projectId: project.id, taskId: 'cc641811-14ed-4d98-9b73-32cb98417982', owner: 'reader',
  state: 'IN_PROGRESS', reason: '等待核对', nextAction: '核对交付依据', at: '2026-12-21T02:00:00Z',
}
const overview = {
  asOf: '2026-12-21T06:00:00Z', factsRevision: 'r1',
  sections: { tasks: { coverage: 'complete', items: [task] }, evidence: { coverage: 'unknown', items: [] } },
}
const localSummary = { ...overview, accessRevision: 'access-1' }
const summary = {
  ...localSummary, factsRevision: 'r2', sections: {
    ...overview.sections, evidence: {
      coverage: 'partial', items: [{ repository: 'team/pay', mr: 42, sha: 'abc1234', at: task.at, accessKey: 'pay' }],
    },
  },
}

function openWorkbench(
  readSummary: () => Promise<Response>,
  readOverview: (url: URL) => Response = () => Response.json(overview),
) {
  history.replaceState(null, '', '/workbench/')
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.stubGlobal('fetch', async (url: string, request: RequestInit) => {
    if (url === '/api/account-session') return Response.json(session)
    if (new Headers(request.headers).get('X-Session-Generation') !== session.generation)
      return new Response(null, { status: 409 })
    if (url === '/api/projects') return Response.json([project])
    if (url.startsWith('/api/workbench/overview')) return readOverview(new URL(url, location.origin))
    const path = '/api/workbench/projects/' + project.id + '/tasks/' + task.taskId + '/summary'
    if (url === path) return readSummary()
    if (url === path + '/access') return Response.json({ accessRevision: localSummary.accessRevision })
    return new Response(null, { status: 404 })
  })
  const user = userEvent.setup()
  render(<App />)
  return user
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

test('从个人概览进入项目后，键盘展开部分可见的摘要并返回原任务', async () => {
  const user = openWorkbench(async () => Response.json(summary))
  await user.click(await screen.findByRole('button', { name: '进入项目' }))
  const trigger = await screen.findByRole('button', { name: '查看摘要' })
  trigger.focus()
  await user.keyboard('{Enter}')
  const drawer = await screen.findByRole('dialog', { name: '任务摘要' })
  expect(await within(drawer).findByText(/team\/pay/)).toBeVisible()
  expect(drawer).toHaveTextContent('部分')
  expect(drawer).toHaveTextContent('进行中')
  expect(drawer).toHaveTextContent('等待核对')
  expect(drawer).toHaveTextContent('核对交付依据')
  expect(drawer).toHaveTextContent('部署未知')
  await user.keyboard('{Escape}')
  await waitFor(() => expect(trigger).toHaveFocus())
})

test('缺少访问版本或来源凭据时不展示摘要，重新取得完整数据后可读', async () => {
  const { evidence } = summary.sections
  const unverified = { ...evidence, items: [{ ...evidence.items[0], accessKey: '' }] }
  const responses = [
    { ...summary, accessRevision: null },
    { ...summary, sections: { ...summary.sections, evidence: unverified } },
    summary,
  ]
  const user = openWorkbench(async () => Response.json(responses.shift()))
  await user.click(await screen.findByRole('button', { name: '查看摘要' }))
  const drawer = within(await screen.findByRole('dialog', { name: '任务摘要' }))
  for (let i = 0; i < 2; i++) {
    expect(await drawer.findByRole('alert')).toHaveTextContent('无法读取任务摘要')
    expect(drawer.queryByText(/team\/pay/)).not.toBeInTheDocument()
    await user.click(drawer.getByRole('button', { name: '重试' }))
  }
  expect(await drawer.findByText(/team\/pay/)).toBeVisible()
})

test('摘要刷新先隐藏上次的依据，权限变更后不会恢复，重试仍可读本地状态', async () => {
  let respond!: (response: Response) => void
  const pending = new Promise<Response>(resolve => { respond = resolve })
  let read = async () => Response.json(summary)
  const user = openWorkbench(() => read())
  await user.click(await screen.findByRole('button', { name: '进入项目' }))
  await user.click(await screen.findByRole('button', { name: '查看摘要' }))
  const drawer = within(await screen.findByRole('dialog', { name: '任务摘要' }))
  await drawer.findByText(/team\/pay/)
  read = () => pending
  await user.click(drawer.getByRole('button', { name: '刷新摘要' }))
  await drawer.findByText('正在读取摘要…')
  expect(drawer.queryByText(/team\/pay/)).not.toBeInTheDocument()
  respond(new Response(null, { status: 409 }))
  expect(await drawer.findByRole('alert')).toHaveTextContent('权限')
  expect(drawer.queryByText(/team\/pay/)).not.toBeInTheDocument()
  read = async () => Response.json(localSummary)
  await user.click(drawer.getByRole('button', { name: '重试' }))
  expect(await drawer.findByText('等待核对')).toBeVisible()
  expect(drawer.getByText('未知')).toBeVisible()
  expect(drawer.queryByText(/team\/pay/)).not.toBeInTheDocument()
})

test('翻页时保留项目筛选，但不会把个人游标带入项目，返回首屏仍按项目读取', async () => {
  const user = openWorkbench(async () => Response.json(summary), url => {
    const scope = url.searchParams.get('project') ?? 'personal'
    const cursor = url.searchParams.get('cursor')
    if (cursor && cursor !== scope + '+/=') return new Response(null, { status: 409 })
    const reason = (scope === 'personal' ? '个人' : '项目') + (cursor ? '第二页' : '第一页')
    const tasks = {
      ...overview.sections.tasks, items: [{ ...task, reason }], count: 2, nextCursor: cursor ? null : scope + '+/=',
    }
    return Response.json({ ...overview, sections: { ...overview.sections, tasks } })
  })
  await user.click(await screen.findByRole('button', { name: '下一页' }))
  expect(await screen.findByText('个人第二页')).toBeVisible()
  await user.click(screen.getByRole('button', { name: '进入项目' }))
  expect(await screen.findByText('项目第一页')).toBeVisible()
  await user.click(screen.getByRole('button', { name: '下一页' }))
  expect(await screen.findByText('项目第二页')).toBeVisible()
  await user.click(screen.getByRole('button', { name: '返回首页' }))
  expect(await screen.findByText('项目第一页')).toBeVisible()
})

test('可从个人列表直接预览指定项目任务，关闭后迟到的旧响应不会覆盖下次查询', async () => {
  let respond!: (response: Response) => void
  const pending = new Promise<Response>(resolve => { respond = resolve })
  let read = () => pending
  const user = openWorkbench(() => read())
  const trigger = await screen.findByRole('button', { name: '查看摘要' })
  await user.click(trigger)
  const first = within(await screen.findByRole('dialog', { name: '任务摘要' }))
  await first.findByText('正在读取摘要…')
  await user.keyboard('{Escape}')
  read = async () => Response.json(localSummary)
  await user.click(trigger)
  const second = within(await screen.findByRole('dialog', { name: '任务摘要' }))
  await second.findByText('未知')
  await act(async () => { respond(Response.json(summary)); await pending })
  expect(second.getByText(/支付中心/)).toBeVisible()
  expect(second.queryByText(/team\/pay/)).not.toBeInTheDocument()
})
