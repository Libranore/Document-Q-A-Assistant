import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, expect, test, vi } from 'vitest'
import { BriefAnalysis } from './BriefAnalysis'

const scope = { window: 'today', factsRevision: 'facts', accessRevision: 'access' }
const cancelled = { ...scope, topic: 'summary', jobId: 'job', state: 'cancelled', billingUncertain: true }
function mount() {
  render(<QueryClientProvider client={new QueryClient()}>
    <BriefAnalysis generation="login" scope={scope} />
  </QueryClientProvider>)
}
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

test('先只读恢复取消与费用提示，再允许本人主动刷新', async () => {
  let finish!: (response: Response) => void
  const requests: string[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.includes('topic=changes')) return new Response(null, { status: 204 })
    requests.push((init.method ?? 'GET') + ' ' + url)
    if (url.includes('/current?')) return new Promise<Response>(resolve => { finish = resolve })
    return Response.json({ ...scope, topic: 'summary', jobId: 'next', state: 'pending' })
  })
  mount()
  const refresh = screen.getByRole('button', { name: '刷新解读' })
  expect(refresh).toBeDisabled()
  await waitFor(() => expect(finish).toBeDefined())
  await act(async () => finish(Response.json(cancelled)))
  expect(await screen.findByText(/可能已计费/)).toBeVisible()
  expect(screen.getByText(/本次解读已取消/)).toBeVisible()
  expect(requests).toEqual(['GET /api/workbench/briefs/current?window=today&topic=summary'])
  await act(async () => refresh.click())
  await waitFor(() => expect(requests.filter(r => r.startsWith('POST'))).toEqual(['POST /api/workbench/briefs/refresh']))
})

test.each([cancelled, { previousBillingUncertain: true }, { ...cancelled, state: 'uncertain' }])('刷新返回 503 仍显示可能已计费并阻止重复提交 %o', async current => {
  let writes = 0
  let reads = 0
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.includes('topic=changes')) return new Response(null, { status: 204 })
    if (url.includes('/current?')) return ++reads === 2 ? new Response(null, { status: 503 }) : Response.json(current)
    writes++
    return new Response(null, { status: 503 })
  })
  mount()
  expect(await screen.findByText(/可能已计费/)).toBeVisible()
  const refresh = screen.getByRole('button', { name: '刷新解读' })
  await act(async () => refresh.click())
  const check = await screen.findByRole('button', { name: '重新核对' })
  expect(refresh).toBeDisabled()
  expect(screen.getByText(/可能已计费/)).toBeVisible()
  await act(async () => refresh.click())
  await act(async () => check.click())
  await waitFor(() => expect(reads).toBe(2))
  expect(refresh).toBeDisabled()
  expect(screen.getByText(/可能已计费/)).toBeVisible()
  await act(async () => check.click())
  await waitFor(() => expect(refresh).toBeEnabled())
  expect(screen.getByText(/可能已计费/)).toBeVisible()
  expect(reads).toBe(3)
  expect(writes).toBe(1)
})

test('恢复时不展示其他事实或权限版本的解读', async () => {
  vi.stubGlobal('fetch', async (url: string) => url.includes('topic=changes') ? new Response(null, { status: 204 }) : Response.json({ ...cancelled, accessRevision: 'old', state: 'complete',
    result: '不得显示的解读', analyzedAt: '2026-01-01T00:00:00Z' }))
  mount()
  expect(await screen.findByText(/事实或范围已变化/)).toBeVisible()
  expect(screen.queryByText('不得显示的解读')).toBeNull()
  expect(screen.getByRole('button', { name: '刷新解读' })).toBeDisabled()
})

test('旧解读失效时只保留此前费用提示，主动刷新后费用记录和新结果分开显示', async () => {
  const writes: string[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.includes('topic=changes')) return new Response(null, { status: 204 })
    if (init.method === 'POST') writes.push(url)
    if (url.includes('/current?')) return Response.json({ previousBillingUncertain: true })
    return Response.json({ ...scope, topic: 'summary', jobId: 'next', state: 'complete', result: '新结果',
      analyzedAt: '2026-01-01T00:00:00Z', previousBillingUncertain: true, billingUncertain: false })
  })
  mount()
  expect(await screen.findByText(/此前.*可能已计费/)).toBeVisible()
  expect(screen.queryByText(/本次解读已取消/)).toBeNull()
  expect(writes).toEqual([])
  await act(async () => screen.getByRole('button', { name: '刷新解读' }).click())
  expect(await screen.findByText('新结果')).toBeVisible()
  expect(screen.getByText(/此前.*可能已计费/)).toBeVisible()
  expect(writes).toEqual(['/api/workbench/briefs/refresh'])
})
