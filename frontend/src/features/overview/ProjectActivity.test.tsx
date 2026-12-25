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
