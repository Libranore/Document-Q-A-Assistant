import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, test, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Drafts } from './Drafts'

const identity = { account: 'owner', generation: 'g1' }
const project = { name: '订单', creator: 'owner', id: 'project-1', accepted: true, membershipRevision: 'initial' }
const draft = {
  id: 'draft-1', owner: 'owner', status: 'DRAFT', draftVersion: 1, issueRepositoryId: 21,
  target: { repository: 'order', issue: 23, environment: 'test', configuration: 'blue' },
  mergeRequests: [{ repositoryId: 21, repository: 'order', mr: 37 }],
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function open() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  const user = userEvent.setup()
  render(<QueryClientProvider client={client}><Drafts project={project} identity={identity} /></QueryClientProvider>)
  return user
}

test('原 MR 不可读，保留可读需求，保存修正前禁止开始', async () => {
  let saved: unknown
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    expect(new Headers(init.headers).get('X-Session-Generation')).toBe('g1')
    if (url.endsWith('/tasks')) return Response.json([draft])
    if (url.endsWith('/sources')) return Response.json({ sources: [{ id: 21, path: 'order' }], partial: false })
    if (url.endsWith('/scope')) return Response.json(saved ? { ...draft, draftVersion: 2 } : { ...draft, repair: true, mergeRequests: [] })
    if (url.endsWith('/draft') && init.method === 'PUT') {
      saved = JSON.parse(String(init.body))
      return Response.json({ ...draft, draftVersion: 2 })
    }
    return new Response(null, { status: 404 })
  })
  const user = open()
  await user.click(screen.getByText('交付草稿'))
  await user.click(await screen.findByRole('button', { name: /draft-1/ }))
  expect(await screen.findByText(/请重新保存/)).toBeVisible()
  expect(screen.getByLabelText('需求编号')).toHaveValue('23')
  await user.type(screen.getByLabelText('MR 编号'), '37')
  await user.click(screen.getByText('添加 MR'))
  expect(screen.getByText('确认开始核对')).toBeDisabled()
  await user.click(screen.getByText('保存草稿'))
  expect(await screen.findByText(/草稿 v2/)).toBeVisible()
  expect(saved).toMatchObject({ version: 1, issueRepositoryId: 21, issue: 23,
    configuration: 'blue', environment: 'test', mergeRequests: [{ repositoryId: 21, mr: 37 }] })
  expect(screen.getByText('确认开始核对')).toBeEnabled()
})

test('保存后其他标签开始核对，锁定清单清除原草稿提示', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  let current = draft
  let locked = false
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/tasks')) return Response.json([draft])
    if (url.endsWith('/sources')) return Response.json({ sources: [{ id: 21, path: 'order' }], partial: false })
    if (init.method === 'PUT') current = { ...draft, draftVersion: 2 }
    return Response.json(locked ? { ...current, status: 'IN_PROGRESS', draftVersion: null } : current)
  })
  const user = open()
  await user.click(screen.getByText('交付草稿'))
  await user.click(await screen.findByRole('button', { name: /draft-1/ }))
  await user.type(await screen.findByLabelText('配置'), '-2')
  await user.click(screen.getByText('保存草稿'))
  expect(await screen.findByText(/草稿 v2/)).toBeVisible()
  expect(screen.getByText('已保存草稿。')).toBeVisible()
  locked = true
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(await screen.findByText(/清单已锁定/)).toBeVisible()
  expect(screen.queryByText('已保存草稿。')).toBeNull()
})

test('旧版本开始冲突后重新获取范围，已锁定记录只允许复制', async () => {
  let started = false
  let submissions = 0
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/tasks')) return Response.json([draft])
    if (url.endsWith('/sources')) return Response.json({ sources: [{ id: 21, path: 'order' }], partial: false })
    if (url.endsWith('/scope')) return Response.json(started
      ? { ...draft, draftVersion: null, status: 'IN_PROGRESS', target: { ...draft.target, environment: 'production' } }
      : draft)
    if (url.endsWith('/start')) {
      expect(init.method).toBe('POST')
      expect(JSON.parse(String(init.body))).toEqual({ version: 1 })
      started = true
      submissions++
      return new Response(null, { status: 409 })
    }
    return new Response(null, { status: 404 })
  })
  const user = open()
  await user.click(screen.getByText('交付草稿'))
  await user.click(await screen.findByRole('button', { name: /draft-1/ }))
  await user.click(await screen.findByText('确认开始核对'))
  expect(await screen.findByText(/清单已锁定/)).toBeVisible()
  expect(screen.getByText(/production/)).toBeVisible()
  expect(screen.queryByText('保存草稿')).toBeNull()
  expect(screen.queryByText('添加 MR')).toBeNull()
  expect(screen.getByText('复制为新草稿')).toBeEnabled()
  expect(submissions).toBe(1)
})

test('关闭后取消读取，迟到的仓库资料不能覆盖当前列表', async () => {
  let release: (response: Response) => void = () => {}
  let signal: AbortSignal | null | undefined
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/tasks')) return Response.json([draft])
    if (url.endsWith('/sources')) {
      signal = init.signal
      return new Promise<Response>(resolve => { release = resolve })
    }
    return Response.json(draft)
  })
  const user = open()
  await user.click(screen.getByText('交付草稿'))
  await user.click(await screen.findByRole('button', { name: /draft-1/ }))
  await user.keyboard('{Escape}')
  expect(signal?.aborted).toBe(true)
  await user.click(screen.getByText('交付草稿'))
  release(Response.json({ sources: [{ id: 21, path: 'order' }], partial: false }))
  expect(await screen.findByRole('button', { name: /draft-1/ })).toBeVisible()
  expect(screen.queryByText(/order/)).toBeNull()
})

test('后台复验失权后清除已打开的草稿和本地修改', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  let revoked = false
  vi.stubGlobal('fetch', async (url: string) => {
    if (revoked) return new Response(null, { status: 404 })
    if (url.endsWith('/tasks')) return Response.json([draft])
    if (url.endsWith('/sources')) return Response.json({ sources: [{ id: 21, path: 'order' }], partial: true })
    return Response.json(draft)
  })
  const user = open()
  await user.click(screen.getByText('交付草稿'))
  await user.click(await screen.findByRole('button', { name: /draft-1/ }))
  expect(await screen.findByText(/仓库查询未完成/)).toBeVisible()
  await user.type(screen.getByLabelText('配置'), '-temporary')
  revoked = true
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(await screen.findByRole('alert')).toHaveTextContent('无法读取')
  expect(screen.queryByText(/order/)).toBeNull()
  expect(screen.queryByDisplayValue('blue-temporary')).toBeNull()
})

test('轮询增删无关仓库保留输入，失权的临时 MR 和编号清除并要求保存', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  let sources = [{ id: 21, path: 'order' }, { id: 31, path: 'goods' }]
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/tasks')) return Response.json([draft])
    if (url.endsWith('/sources')) return Response.json({ sources, partial: false })
    return Response.json(draft)
  })
  const user = open()
  const poll = async () => act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  await user.click(screen.getByText('交付草稿'))
  await user.click(await screen.findByRole('button', { name: /draft-1/ }))
  await user.type(await screen.findByLabelText('需求编号'), '4')
  await user.type(screen.getByLabelText('目标环境'), '-new')
  await user.type(screen.getByLabelText('配置'), '-new')
  await user.selectOptions(screen.getByLabelText('MR 所属仓库'), '31')
  await user.type(screen.getByLabelText('MR 编号'), '98')
  await user.click(screen.getByText('添加 MR'))
  await user.type(screen.getByLabelText('MR 编号'), '99')
  sources = [...sources, { id: 41, path: 'unrelated' }]
  await poll()
  expect(await screen.findAllByRole('option', { name: 'unrelated' })).toHaveLength(2)
  expect(screen.getByLabelText('需求编号')).toHaveValue('234')
  expect(screen.getByLabelText('目标环境')).toHaveValue('test-new')
  expect(screen.getByLabelText('配置')).toHaveValue('blue-new')
  expect(screen.getByLabelText('MR 编号')).toHaveValue('99')
  expect(screen.getByText('goods !98')).toBeVisible()
  sources = sources.filter(source => source.id !== 31)
  await poll()
  expect(await screen.findByText(/临时选择/)).toBeVisible()
  expect(screen.queryByText(/goods/)).toBeNull()
  expect(screen.getByLabelText('MR 编号')).toHaveValue('')
  expect(screen.getByLabelText('配置')).toHaveValue('blue-new')
  expect(screen.getByText('确认开始核对')).toBeDisabled()
})
