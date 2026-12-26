import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, expect, test, vi } from 'vitest'
import { personalSummary } from './Privacy'
import { PersonalHistory } from './Personal'

test('摘要保留多来源决定和未决项', () => {
  const citation = { manualId: 'm', filename: '支付规则', position: 1, start: 0, end: 3 }
  const summary = personalSummary([{ id: 'turn', question: '重试', status: 'COMPLETE', events: [
    { type: 'supported', item: { item: '规则', sources: [{ text: '三次', citation }, { text: '间隔一秒', citation }] } },
    { type: 'complete', missing: ['例外'] },
  ] }])
  expect(summary.decision).toBe('三次；间隔一秒')
  expect(summary.gaps).toBe('例外')
})

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

test('无版本的旧引用回到首版段落，偏移按段内计算，关闭回到引用', async () => {
  const user = userEvent.setup()
  const citation = { manualId: 'm', filename: '支付规则', position: 2, start: 3, end: 5 }
  const text = '早先 8 次。\n\n重试 3次。'
  let removed = false
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    expect(new Headers(init.headers).get('X-Session-Generation')).toBe('g')
    if (path === '/api/manuals') return Response.json([])
    if (path === '/api/conversations') return Response.json(removed ? [] : [{ id: 'c', question: '支付重试' }])
    if (path === '/api/conversations/c') return Response.json([{ id: 't', question: '支付重试', status: 'COMPLETE',
      events: [{ type: 'supported', item: { item: '重试', text: '3次', citation } }] }])
    if (path === '/api/manuals/m/versions/1/source/2')
      return Response.json({ text, passageStart: text.indexOf('重试'), passageEnd: text.length })
    return new Response(null, { status: 404 })
  })
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <PersonalHistory identity={{ account: 'owner', generation: 'g' }} />
  </QueryClientProvider>)
  await user.click(await screen.findByRole('button', { name: '支付重试' }))
  const link = await screen.findByRole('button', { name: /支付规则 · V1/ })
  await user.click(link)
  expect(await screen.findByText('3次', { selector: 'mark' })).toBeVisible()
  await user.keyboard('{Escape}')
  expect(link).toHaveFocus()
  removed = true
  await vi.waitFor(() => expect(link).not.toBeInTheDocument(), { timeout: 4000 })
})
