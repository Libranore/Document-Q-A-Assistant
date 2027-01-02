import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, expect, test, vi } from 'vitest'
import { AssistantFrame, AssistantProvider, type AssistantMemory } from './Assistant'

vi.mock('@/app/session', () => ({ useWorkspace: () => ({ narrow: false, go: vi.fn() }) }))
afterEach(() => {
  cleanup()
  sessionStorage.clear()
  vi.unstubAllGlobals()
})

function mount() {
  const identity = { generation: 'session', account: 'reader' }
  const joined = ['甲', '乙'].map(id => ({ id, name: id, creator: 'owner', accepted: true, membershipRevision: '1' }))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const memory: AssistantMemory = {}
  const frame = (index: number, generation = 'session') =>
    <QueryClientProvider client={client}>
      <AssistantProvider key={generation + index} identity={{ ...identity, generation }} memory={memory} joined={joined} current={joined[index]}>
        <AssistantFrame><p>页面</p></AssistantFrame>
      </AssistantProvider>
    </QueryClientProvider>
  const view = render(frame(0))
  return (index: number, generation?: string) => view.rerender(frame(index, generation))
}

test('从甲切到空白乙，迟到的甲回答不会写入乙，换号清除草稿', async () => {
  const user = userEvent.setup()
  let release!: (value: Response) => void
  const late = new Promise<Response>(resolve => { release = resolve })
  const spy = vi.fn((url: string) => {
    if (url.endsWith('/repositories')) return Response.json({ repositories: [] })
    if (url.endsWith('/conversations/first')) return late
    if (url.endsWith('/conversations?history=true'))
      return Response.json(decodeURI(url).includes('/甲/') ? [{ id: 'first', question: '甲私有问题' }] : [])
    throw Error(url)
  })
  vi.stubGlobal('fetch', spy)
  const visit = mount()
  await user.click(screen.getByRole('button', { name: '打开助手' }))
  await vi.waitFor(() => expect(spy.mock.calls.some(([url]) => url.endsWith('/conversations/first'))).toBe(true))
  visit(1)
  const input = await screen.findByLabelText('向助手提问')
  await user.type(input, '乙草稿')
  await act(async () => release(Response.json({ id: 'first', question: '甲私有问题', answer: '甲迟到', scope: '本地' })))
  expect(document.body).not.toHaveTextContent('甲迟到')
  expect(input).toHaveValue('乙草稿')
  visit(1, 'new')
  await user.click(screen.getByRole('button', { name: '打开助手' }))
  expect(await screen.findByLabelText('向助手提问')).toHaveValue('')
})

test.each([true, false])('助手恢复跨页草稿前单独核实会话，可读 %s', async readable => {
  const old = { id: 'old', question: readable ? '原问题' : '所选资料不可读', answer: '原回答', scope: '本地' }
  const latest = { id: 'new', question: '新问题', answer: '新回答', scope: '本地' }
  let release!: () => void
  const waiting = new Promise<void>(resolve => { release = resolve })
  const spy = vi.fn(async (url: string) => {
    if (url.endsWith('/repositories')) return Response.json({ repositories: [] })
    if (url.endsWith('/conversations?history=true'))
      return Response.json([latest], { headers: { 'X-History-Next': '20' } })
    if (url.endsWith('/conversations/new')) return Response.json(latest)
    if (url.endsWith('/conversations/old')) {
      await waiting
      return Response.json(old)
    }
    throw Error(url)
  })
  vi.stubGlobal('fetch', spy)
  const { ProjectHistory } = await import('./Project')
  const host = document.body.appendChild(document.createElement('div'))
  const project = { id: 'a', name: '甲', creator: 'owner', accepted: true, membershipRevision: '1' }
  render(<QueryClientProvider client={new QueryClient()}>
    <ProjectHistory identity={{ account: 'reader', generation: 'g' }} project={project}
      assistant={{ host, save: vi.fn(), remember: vi.fn(),
        draft: { revision: '1', selected: 'old', fields: { question: '跨页草稿' } } }} />
  </QueryClientProvider>)
  await vi.waitFor(() => expect(spy.mock.calls.some(([url]) => url.endsWith('/conversations/old'))).toBe(true))
  expect(screen.queryByLabelText('向助手提问')).toBeNull()
  release()
  expect(await screen.findByLabelText('向助手提问')).toHaveValue(readable ? '跨页草稿' : '')
  if (!readable) expect(host).not.toHaveTextContent('原回答')
  host.remove()
})

test('主动指定日期和分支时，报告不得覆盖或补加 MR', async () => {
  const user = userEvent.setup()
  let body: unknown
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    if (url.endsWith('/repositories')) return Response.json({ repositories: [{ id: 21, path: 'team/pay' }] })
    if (url.endsWith('/conversations?history=true')) return Response.json([])
    body = JSON.parse(String(init.body))
    return Response.json({ id: null })
  })
  const { ProjectHistory } = await import('./Project')
  const host = document.createElement('div')
  document.body.appendChild(host)
  const project = { id: 'a', name: '甲', creator: 'owner', accepted: true, membershipRevision: '1' }
  render(<QueryClientProvider client={new QueryClient()}>
    <ProjectHistory identity={{ account: 'reader', generation: 'g' }} project={project}
      assistant={{ host, save: vi.fn(), remember: vi.fn(),
        page: { kind: 'report', label: '完整报告', project: 'a', mr: 42, issue: 7, repository: 'team/pay' } }} />
  </QueryClientProvider>)
  const editor = await screen.findByLabelText('向助手提问')
  await user.type(editor, '改查 !13')
  await user.click(screen.getByRole('button', { name: '发送问题' }))
  expect(screen.getByRole('alert')).toHaveTextContent('报告已限定')
  expect(body).toBeUndefined()
  await user.clear(editor)
  await user.click(screen.getByRole('button', { name: '移除页面' }))
  await user.type(await screen.findByLabelText('查询日期'), '2025-10-09')
  await user.click(screen.getByText('限定查证范围'))
  await user.type(screen.getByLabelText('分支'), 'release')
  await user.type(screen.getByLabelText('向助手提问'), '重试几次？')
  await user.click(screen.getByRole('button', { name: '发送问题' }))
  expect(body).toMatchObject({ asOf: '2025-10-09', scope: { branch: 'release', mr: null, issue: null } })
  host.remove()
})

test.each(['CI/CD 结果如何？', 'I/O 失败怎么处理？', '本仓库的 CI/CD 失败怎么处理？', 'TCP/IP 协议有何要求？', 'CI/CD.', 'team/frontend 的结果', '改查 V4', '改查 CI/CD', '切换到 TCP/IP', '仓库：CI/CD', 'CI/CD!42'])(
  '报告范围识别普通术语与换仓意图 %s', async question => {
    const user = userEvent.setup()
    let body: unknown
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      if (url.endsWith('/repositories')) return Response.json({ repositories: [{ id: 21, path: 'team/pay' }, { id: 31, path: 'team/frontend' }] })
      if (url.endsWith('/conversations?history=true')) return Response.json([])
      body = JSON.parse(String(init.body))
      return Response.json({ id: null })
    })
    const { ProjectHistory } = await import('./Project')
    const host = document.body.appendChild(document.createElement('div'))
    const project = { id: 'a', name: '甲', creator: 'owner', accepted: true, membershipRevision: '1' }
    render(<QueryClientProvider client={new QueryClient()}>
      <ProjectHistory identity={{ account: 'reader', generation: 'g' }} project={project}
        assistant={{ host, save: vi.fn(), remember: vi.fn(),
          page: { kind: 'report', label: '完整报告', project: 'a', mr: 42, issue: 7, repository: 'team/pay' } }} />
    </QueryClientProvider>)
    await user.type(await screen.findByLabelText('向助手提问'), question)
    await user.click(screen.getByRole('button', { name: '发送问题' }))
    if (!/^(team|改查|切换到|仓库|CI\/CD!)/.test(question)) {
      expect(body).toMatchObject({ question, scope: { repositoryId: 21, mr: 42, issue: 7 } })
    } else {
      expect(screen.getByRole('alert')).toHaveTextContent('报告已限定')
      expect(body).toBeUndefined()
    }
    host.remove()
  })
