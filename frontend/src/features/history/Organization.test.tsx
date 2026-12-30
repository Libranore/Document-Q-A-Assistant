import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, expect, test, vi } from 'vitest'
import { PersonalHistory } from './Personal'
import { Organization } from './Organization'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

test('标题检索区分同名收藏，切换账号后清空关键词与结果', async () => {
  const user = userEvent.setup()
  const entries = ['a', 'b'].map(id => ({ id, question: '原问题',
    organization: { root: id, favorite: id === 'a', title: '支付 API', revision: 2 } }))
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) =>
    Response.json(path === '/api/conversations' && new Headers(init.headers).get('X-Session-Generation') === 'a' ? entries : []))
  const client = new QueryClient()
  const view = (account: string) => <QueryClientProvider client={client}>
    <PersonalHistory identity={{ account, generation: account }} />
  </QueryClientProvider>
  const { rerender } = render(view('a'))
  await user.type(await screen.findByRole('searchbox', { name: '搜索会话标题' }), 'api')
  expect(screen.getAllByRole('button', { name: '支付 API' })).toHaveLength(2)
  await user.click(screen.getByRole('button', { name: '仅看收藏' }))
  expect(screen.getByText('1 个会话')).toBeVisible()
  expect(screen.getByRole('button', { name: '支付 API' })).toBeVisible()
  rerender(view('b'))
  expect(screen.getByRole('searchbox')).toHaveValue('')
  expect(screen.queryByText('支付 API')).not.toBeInTheDocument()
})

test.each([0, 1])('其他标签改名时保留本次草稿，要求重新核对后再提交（版本 %i）', async initial => {
  const user = userEvent.setup()
  let revision = initial
  const calls: unknown[] = []
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    if (path === '/api/conversations/c/organization') {
      calls.push(JSON.parse(String(init.body)))
      revision++
      return new Response(null, { status: revision === initial + 1 ? 409 : 204 })
    }
    return Response.json(path === '/api/conversations' ? [{ id: 'c', question: '原始轮次',
      organization: revision ? { root: 'c', favorite: false, title: ['原名', '同时改名', '新名'][revision - initial], revision } : undefined }] : [])
  })
  render(<QueryClientProvider client={new QueryClient()}>
    <PersonalHistory identity={{ account: '同账号', generation: 'g' }} />
  </QueryClientProvider>)
  await user.click(await screen.findByRole('button', { name: '重命名会话' }))
  const input = screen.getByLabelText('会话名称')
  await user.clear(input)
  await user.type(input, '新名')
  await user.click(screen.getByRole('button', { name: '保存名称' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('已变化')
  expect(input).toHaveValue('新名')
  await user.click(await screen.findByRole('button', { name: '确认使用我的名称' }))
  expect(await screen.findByRole('button', { name: '新名' })).toBeVisible()
  expect(calls).toEqual([{ title: '新名', revision: initial }, { title: '新名', revision: initial + 1 }])
})

test('收藏视图以会话为单位，命中打开最新追问，旧轮次不会重复计数', async () => {
  const user = userEvent.setup()
  const organization = { root: 'first', favorite: true, title: '支付核对', revision: 2 }
  const entries = ['follow', 'first'].map(id => ({ id, question: '追问', organization }))
  const select = vi.fn()
  render(<QueryClientProvider client={new QueryClient()}>
    <Organization identity={{ account: 'reader', generation: 'g' }} project="p"
      entries={entries} disabled={false} open={select} />
  </QueryClientProvider>)
  await user.click(screen.getByRole('button', { name: '仅看收藏' }))
  expect(screen.getByText('1 个会话')).toBeVisible()
  await user.click(screen.getByRole('button', { name: '支付核对' }))
  expect(select).toHaveBeenCalledWith('follow')
})
