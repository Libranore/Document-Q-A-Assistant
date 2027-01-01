import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, test, vi } from 'vitest'
import { RecentList } from './Recent'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

test('键盘打开最近访问只传恢复标识，隐藏失权项目', async () => {
  const user = userEvent.setup()
  const visit = vi.fn()
  const id = crypto.randomUUID()
  const key = crypto.randomUUID()
  const item = { kind: 'conversation', id, key, title: '复核计划', visited: new Date() }
  vi.stubGlobal('fetch', async () => Response.json([item, { ...item, key: 'revoked', title: '旧项目标题', project: 'withdrawn' }]))
  render(<QueryClientProvider client={new QueryClient()}><MemoryRouter>
    <RecentList visit={visit} identity={{ generation: 'test', account: 'reader' }} joined={[]} />
  </MemoryRouter></QueryClientProvider>)
  const button = await screen.findByRole('button', { name: /复核计划/ })
  expect(screen.queryByText('旧项目标题')).toBeNull()
  expect(visit).not.toHaveBeenCalled()
  await user.tab()
  expect(button).toHaveFocus()
  await user.keyboard('{Enter}')
  expect(visit).toHaveBeenCalledWith('/?view=history&resume=' + key)
})
