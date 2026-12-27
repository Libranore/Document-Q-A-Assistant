import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, expect, test, vi } from 'vitest'
import { PersonalHistory } from './Personal'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })
function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const host = document.body.appendChild(document.createElement('section'))
  const remember = vi.fn()
  const view = (generation: string, conversation?: string) =>
    <QueryClientProvider client={client}>
      <PersonalHistory key={generation} identity={{ generation, account: generation }}
        assistant={{ host, conversation, remember }} />
    </QueryClientProvider>
  return { view, remember }
}

test('刷新后手册版本已变化，确认前不可沿用新版', async () => {
  const user = userEvent.setup()
  vi.stubGlobal('fetch', async (url: string) => url.endsWith('/reference')
    ? new Response(null, { status: 204 })
    : Response.json(url === '/api/manuals'
    ? [{ id: 'm', filename: '文档', latestAvailableVersion: { number: 2 } }]
    : [{ id: 't', question: '已发送', status: 'COMPLETE',
      events: [{ type: 'scope', scope: [{ id: 'm', filename: '文档', version: 1 }] }] }]))
  render(setup().view('a', 'c'))
  await user.type(await screen.findByRole('textbox'), '追问')
  expect(screen.getByRole('button', { name: '发送问题' })).toBeDisabled()
  await user.click(screen.getByRole('button', { name: /重新选择/ }))
  await user.click(screen.getByRole('checkbox', { name: /文档/ }))
  expect(screen.getByRole('button', { name: '发送问题' })).toBeEnabled()
})

test('切换账号后迟到的问答流不能覆盖新草稿或会话定位', async () => {
  const user = userEvent.setup()
  let resolve!: (v: Response) => void
  vi.stubGlobal('fetch', async (url: string) => url === '/api/questions'
    ? new Promise<Response>(done => { resolve = done })
    : Response.json([{ id: 'm', filename: '文档', latestAvailableVersion: { number: 1 } }]))
  const { view, remember } = setup()
  const app = render(view('a'))
  await user.click(await screen.findByLabelText(/文档/))
  await user.type(screen.getByRole('textbox'), '旧问题')
  await user.click(screen.getByRole('button', { name: '发送问题' }))
  app.rerender(view('b'))
  await user.type(screen.getByRole('textbox'), '新草稿')
  await act(async () => resolve(new Response(JSON.stringify({ type: 'scope', conversationId: 'stale' }))))
  expect(screen.getByRole('textbox')).toHaveValue('新草稿')
  expect(screen.queryByText('旧问题')).toBeNull()
  expect(remember).not.toHaveBeenCalled()
})

test('来源删除后迟到的核验响应不能复活关联摘要', async () => {
  let resolve!: (v: Response) => void
  const a = { id: 'a', question: '当前问题' }
  const b = { id: 'b', question: '旧问题' }
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/reference')) return new Promise<Response>(done => { resolve = done })
    if (url === '/api/manuals') return Response.json([])
    if (url === '/api/conversations') return Response.json([a, b])
    return Response.json([{ ...a, status: 'COMPLETE', events: [] }])
  })
  render(setup().view('owner', a.id))
  await screen.findByRole('heading', { name: a.question })
  await vi.waitFor(() => expect(resolve).toBeDefined())
  await act(async () => {
    window.dispatchEvent(new CustomEvent('private-history-removed', { detail: [b.id] }))
    resolve(Response.json({ ...b, turns: [] }, { headers: { 'X-History-Link-Version': 'old' } }))
  })
  await screen.findByRole('button', { name: '发送问题' })
  expect(screen.queryByRole('region', { name: '关联的历史讨论' })).toBeNull()
  expect(screen.getByRole('heading', { name: a.question })).toBeVisible()
})
