import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ProjectActivity } from './ProjectActivity'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

test('离开项目后迟到的资料不显示也不确认，空项目保留未知覆盖', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const renderProject = (id: string) => <QueryClientProvider client={client}>
    <ProjectActivity key={id} project={id} generation="login" />
  </QueryClientProvider>
  const data = (project: string) => Response.json({
    counts: { open: 0, risks: 0, changes: 0, documents: 0 },
    highlights: { changes: [], open: [], risks: [], documents: project === 'a'
      ? [{ title: '旧空间资料', key: 'doc', reason: 'V1' }] : [] },
    receipt: { token: project }, asOf: '2026-12-24T16:00:00Z', zone: 'Asia/Shanghai',
  })
  let release!: (response: Response) => void
  const seen: string[] = []
  vi.stubGlobal('fetch', async (url: string, opts: RequestInit) => {
    if (url.endsWith('/seen')) {
      seen.push(JSON.parse(String(opts.body)).token)
      return Response.json({})
    }
    if (url.includes('repository-coverage')) return new Response(null, { status: 503 })
    if (url.includes('project=a')) return new Promise<Response>(resolve => { release = resolve })
    return data('b')
  })
  const view = render(renderProject('a'))
  await waitFor(() => expect(release).toBeDefined())
  view.rerender(renderProject('b'))
  expect(await screen.findByText(/同步范围未知/)).toBeVisible()
  await act(async () => release(data('a')))
  await waitFor(() => expect(seen).toEqual(['b']))
  expect(screen.queryByText('旧空间资料')).toBeNull()
})

test('个人简报显示变化后才回执，迟到的旧窗口和未展示的后页不推进游标', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const seen: string[] = []
  let release!: (response: Response) => void
  const data = (token: string, more = false) => Response.json({
    counts: { open: 0, risks: 0, changes: 2, documents: 0 },
    highlights: { open: [], risks: [], changes: [] },
    accessRevision: "allowed", items: [{ key: token, reason: '创建', title: token }],
    receipt: more ? undefined : { token }, nextCursor: more ? 'more' : undefined,
    asOf: '2026-12-24T16:00:00Z', zone: 'Asia/Shanghai',
  })
  vi.stubGlobal('fetch', async (url: string, opts: RequestInit) => {
    if (url.endsWith('/seen')) {
      seen.push(JSON.parse(String(opts.body)).token)
      return Response.json({})
    }
    if (url.includes('access=')) return Response.json({ accessRevision: 'allowed' })
    if (url.includes('cursor=more')) return new Promise<Response>(resolve => { release = resolve })
    return url.includes('today') ? data('第一项', true) : data('七日范围')
  })
  render(<QueryClientProvider client={client}><ProjectActivity generation="login" /></QueryClientProvider>)
  expect(await screen.findByText(/第一项/)).toBeVisible()
  expect(screen.getByText('暂无未结交付')).toBeVisible()
  await act(async () => screen.getByRole('button', { name: '继续查看变化' }).click())
  await waitFor(() => expect(release).toBeDefined())
  await act(async () => screen.getByRole('button', { name: '近七天' }).click())
  await act(async () => release(data('上一窗口')))
  await waitFor(() => expect(seen).toEqual(['七日范围']))
  expect(screen.queryByText(/上一窗口/)).toBeNull()
})

test('个人简报授权复验不匹配时隐藏明细与摘要，不能确认旧窗口', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const seen: string[] = []
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.includes('access=')) return Response.json({ accessRevision: 'revoked' })
    if (url.endsWith('/seen')) seen.push(url)
    return Response.json({
      accessRevision: 'previous', counts: { open: 1, risks: 1, changes: 0 },
      highlights: { open: [{ key: 'old', title: '旧结论', reason: '测试失败' }] },
      items: [], receipt: { token: 'forbidden' }, asOf: '2026-12-24T16:00:00Z', zone: 'Asia/Shanghai',
    })
  })
  render(<QueryClientProvider client={client}><ProjectActivity generation="login" /></QueryClientProvider>)
  expect(await screen.findByText(/动态暂不可用/)).toBeVisible()
  expect(screen.queryByText(/旧结论/)).toBeNull()
  expect(seen).toEqual([])
})
