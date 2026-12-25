import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, expect, test, vi } from 'vitest'
import { ProjectHistory } from './Project'

const identity = { generation: 'g1', account: 'reader' }
const project = { id: 'p1', name: '支付', creator: 'author', accepted: true, membershipRevision: 'initial' }
const candidates = [
  { repositoryId: 21, repository: 'team/pay' },
  { repositoryId: 31, repository: 'team/frontend' },
]
const matching = { repositories: candidates.map(r => ({ id: r.repositoryId, path: r.repository })), partial: false }
const previous = { id: 'chat1', question: '!12 如何重试？', scope: 'team/pay · !12', answer: '重试 3 次', repositoryId: 21 }

function open(handle: (path: string, init: RequestInit) => Response | Promise<Response>) {
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    expect(init.cache).toBe('no-store')
    expect(init.redirect).toBe('error')
    expect(new Headers(init.headers).get('X-Session-Generation')).toBe(identity.generation)
    expect(url.startsWith('/api/projects/p1/')).toBe(true)
    return handle(url.slice('/api/projects/p1'.length), init)
  })
  const user = userEvent.setup()
  render(<QueryClientProvider client={new QueryClient()}>
    <ProjectHistory identity={identity} project={project} />
  </QueryClientProvider>)
  return user
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

test('同号 MR 先选仓库再作答，追问传上一轮会话键，能回读原问题', async () => {
  const asks: unknown[] = []
  const user = open((path, init) => {
    if (path === '/repositories') return Response.json(matching)
    if (path === '/conversations?history=true') return Response.json(asks.length ? [previous] : [])
    if (path === '/conversations/chat1') return Response.json(previous)
    if (path === '/conversations/chat2') return Response.json({
      ...previous, id: 'chat2', question: '为什么？', answer: '为避免重复扣款', previousId: 'chat1',
    })
    if (path === '/questions?background=true') {
      expect(init.method).toBe('POST')
      asks.push(JSON.parse(String(init.body)))
      return Response.json(asks.length === 1 ? { id: null, candidates }
        : { id: asks.length === 2 ? 'chat1' : 'chat2' })
    }
    return new Response(null, { status: 404 })
  })
  const question = screen.getByLabelText('你的问题')
  await user.type(question, previous.question)
  await user.click(screen.getByRole('button', { name: '发送问题' }))
  expect(await screen.findByText('请先选择仓库')).toBeVisible()
  expect(screen.queryByText(previous.answer)).toBeNull()
  await user.click(screen.getByRole('button', { name: 'team/pay' }))
  expect(await screen.findByText(previous.answer)).toBeVisible()
  expect(asks[1]).toMatchObject({ question: previous.question, scope: { repositoryId: 21 } })
  await user.type(screen.getByLabelText('你的问题'), '为什么？')
  await user.click(screen.getByRole('button', { name: '发送问题' }))
  expect(await screen.findByText('为避免重复扣款')).toBeVisible()
  expect(asks[2]).toMatchObject({ conversationId: 'chat1', question: '为什么？' })
  await user.click(screen.getByRole('button', { name: '查看上一轮' }))
  expect(await screen.findByText(previous.answer)).toBeVisible()
})

test('撤权刷新后历史标题、回答、引用和打开的原文同步隐藏', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const href = '/api/projects/p1/conversations/chat1/evidence/' + 'b'.repeat(64)
  const citation = { href, path: 'pay.md', label: '原文及批准记录', sha: 'a'.repeat(40), repository: 'team/pay' }
  const doc = { ref: { ...citation, kind: 'MERGE_REQUEST', mr: 12 }, text: '支付规则原文', reviews: [] }
  let revoked = false
  const user = open(path => {
    if (path === '/repositories') return Response.json(revoked ? { repositories: [], partial: true } : matching)
    if (path === '/conversations?history=true') return Response.json([{ id: 'chat1',
      question: revoked ? '所选资料不可读' : '改查 team/pay' }])
    if (revoked) return new Response(null, { status: 404 })
    if (path === '/conversations/chat1') return Response.json({ ...previous, citations: [citation] })
    if (path.endsWith('?expand=true')) return Response.json({ document: doc, history: [{ ...doc, text: '之前审核内容' }] })
    if (path.endsWith('b'.repeat(64))) return Response.json({ document: doc, history: [] })
    return new Response(null, { status: 400 })
  })
  await user.click(await screen.findByRole('button', { name: '改查 team/pay' }))
  await user.click(await screen.findByRole('button', { name: /team\/pay.*pay.md/ }))
  const dialog = within(await screen.findByRole('dialog', { name: '原文及批准记录' }))
  expect(await dialog.findByText('支付规则原文')).toBeVisible()
  await user.click(dialog.getByRole('button', { name: '展开审批历史' }))
  expect(await dialog.findByText('之前审核内容')).toBeVisible()
  revoked = true
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(await screen.findByText('所选资料不可读')).toBeVisible()
  for (const content of ['team/pay', 'pay.md', '支付规则原文', '之前审核内容', previous.answer]) {
    expect(document.body).not.toHaveTextContent(content)
  }
})

test('运行中订阅进度，忽略重复事件，暂停后按原会话继续并重新核权读取回答', async () => {
  let reads = 0
  let resumed = 0
  let updates: ReadableStreamDefaultController<Uint8Array>
  const user = open((path, init) => {
    if (path === '/repositories') return Response.json(matching)
    if (path === '/conversations?history=true') return Response.json([previous])
    if (path === '/conversations/chat1') {
      const status = resumed ? 'complete' : reads++ ? 'paused' : 'running'
      return Response.json({ ...previous, answer: resumed ? previous.answer : '',
        run: { status, pending: '核对审批', reason: '', completed: ['已查找资料'], calls: 1, waitMs: 0 } })
    }
    if (path === '/conversations/chat1/events') return new Response(new ReadableStream({
      start(controller) { updates = controller },
    }))
    if (path === '/conversations/chat1/resume' && init.method === 'POST') {
      resumed++
      return Response.json(previous)
    }
    return new Response(null, { status: 400 })
  })
  await user.click(await screen.findByRole('button', { name: previous.question }))
  expect(await screen.findByText('已查找资料')).toBeVisible()
  const chunk = (part: string) => updates.enqueue(new TextEncoder().encode(part))
  await act(async () => { chunk('event:progress\nid:running-1-1\ndata:{}\n\nevent:progress\nid:pau') })
  expect(reads).toBe(1)
  await act(async () => { chunk('sed-1-1\ndata:{}\n\n') })
  await user.click(await screen.findByRole('button', { name: '继续' }))
  expect(await screen.findByText(previous.answer)).toBeVisible()
  expect(resumed).toBe(1)
  expect(screen.queryByRole('button', { name: '继续' })).toBeNull()
})

test('失去手选仓库后不自动放宽范围，可改问本地资料', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  let revoked = false
  const asks: unknown[] = []
  const user = open((path, init) => {
    if (path === '/repositories') return Response.json(revoked ? { repositories: [], partial: true } : matching)
    if (path === '/conversations?history=true') return Response.json([])
    if (path === '/questions?background=true') {
      asks.push(JSON.parse(String(init.body)))
      return Response.json({ id: 'local' })
    }
    if (path === '/conversations/local') return Response.json({ ...previous, scope: '本地资料' })
    return new Response(null, { status: 404 })
  })
  const picker = screen.getByRole('combobox', { name: '问答仓库' })
  await user.selectOptions(picker, await screen.findByRole('option', { name: 'team/pay' }))
  await user.type(screen.getByLabelText('你的问题'), '如何重试？')
  revoked = true
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(await screen.findByText(/部分仓库暂不可读/)).toBeVisible()
  expect(screen.queryByText('team/pay')).toBeNull()
  expect(screen.getByRole('button', { name: '发送问题' })).toBeDisabled()
  await user.selectOptions(picker, '0')
  await user.click(screen.getByRole('button', { name: '发送问题' }))
  expect(await screen.findByText('本地资料')).toBeVisible()
  expect(asks).toMatchObject([{ scope: { repositoryId: 0 }, conversationId: null }])
})

test('等待澄清时撤销候选仓库，隐藏旧路径并禁止意外改为全项目查询', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  let revoked = false
  const user = open(path => {
    if (path === '/repositories') return Response.json(revoked ? { repositories: [], partial: true } : matching)
    if (path === '/conversations?history=true') return Response.json([])
    if (path === '/questions?background=true') return Response.json({ id: null, candidates })
    return new Response(null, { status: 404 })
  })
  await user.type(screen.getByLabelText('你的问题'), previous.question)
  await user.click(screen.getByRole('button', { name: '发送问题' }))
  expect(await screen.findByRole('button', { name: 'team/pay' })).toBeVisible()
  revoked = true
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(await screen.findByText(/候选仓库不可读/)).toBeVisible()
  expect(document.body).not.toHaveTextContent('team/pay')
  expect(document.body).not.toHaveTextContent('team/frontend')
  expect(screen.getByRole('button', { name: '发送问题' })).toBeDisabled()
})
