import '@testing-library/jest-dom/vitest'
import { test, afterEach, expect, vi } from 'vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import userEvent from '@testing-library/user-event'
import { Decisions } from './Decisions'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

test('键盘查证时按选择的日期重新核权，拒绝后清除历史正文及小业务', async () => {
  const user = userEvent.setup()
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    const url = new URL(path, 'http://localhost')
    if (url.searchParams.get('business') === '计费' && url.searchParams.get('asOf') === '2026-05-01')
      return new Response(null, { status: 403 })
    if (new Headers(init.headers).get('X-Session-Generation') !== 'login') return new Response(null, { status: 409 })
    return Response.json({ partial: true, businesses: ['计费'], entries: [{
      category: 'original', status: '项目资料', text: '周一结算', business: '计费',
      ref: { kind: 'SHARED', sha: 'v2', blob: 'manual', path: '计划.md', at: '2026-01-01T00:00:00Z' },
    }] })
  })
  render(<QueryClientProvider client={new QueryClient()}><Decisions project={{ id: 'p', name: '结算', creator: 'owner', accepted: true, membershipRevision: 'initial' }}
    identity={{ account: 'member', generation: 'login' }} /></QueryClientProvider>)
  const trigger = screen.getByRole('button', { name: '需求与决定' })
  await user.tab()
  await user.keyboard('{Enter}')
  const view = within(await screen.findByRole('dialog'))
  expect(await view.findByText('周一结算')).toBeVisible()
  expect(view.getByText(/覆盖不足/)).toBeVisible()
  await user.selectOptions(view.getByLabelText('小业务'), '计费')
  await user.type(view.getByLabelText('截止日期'), '2026-05-01')
  await user.keyboard('{Enter}')
  expect(await view.findByRole('alert')).toBeVisible()
  expect(view.queryByText('周一结算')).toBeNull()
  expect(view.queryByText('计费')).toBeNull()
  await user.keyboard('{Escape}')
  expect(trigger).toHaveFocus()
})
