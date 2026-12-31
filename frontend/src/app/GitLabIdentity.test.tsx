import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import userEvent from '@testing-library/user-event'
import { test, afterEach, expect, vi } from 'vitest'
import { GitLabSettings } from './GitLabIdentity'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

test('过期时保留原绑定，令牌被拒后清空输入并可用键盘重试', async () => {
  const user = userEvent.setup()
  const changes = vi.fn()
  vi.stubGlobal('fetch', async (path: string, options: RequestInit) => {
    if (path === '/api/gitlab' && new Headers(options.headers).get('X-Session-Generation') === 'login')
      return Response.json({ gitlab: { username: 'reader' }, expired: true, method: 'OAUTH', oauthConfigured: true },
        { headers: { 'X-GitLab-Revision': '42' } })
    if (path === '/api/gitlab/token' && new Headers(options.headers).get('X-GitLab-Revision') === '42')
      return new Response(null, { status: 403 })
    return new Response(null, { status: 400 })
  })
  render(
    <QueryClientProvider client={new QueryClient()}>
      <GitLabSettings identity={{ account: 'me', generation: 'login' }} onChange={changes} />
    </QueryClientProvider>,
  )
  expect(await screen.findByText(/@reader/)).toBeVisible()
  expect(screen.getByRole('button', { name: '重新授权 GitLab' })).toBeEnabled()
  await user.click(screen.getByText('高级选项'))
  const token = screen.getByLabelText('个人只读令牌')
  await user.type(token, 'test-invalid{Enter}')
  expect(await screen.findByRole('alert')).toHaveTextContent('只读权限')
  expect(token).toHaveValue('')
  await waitFor(() => expect(token).toHaveFocus())
  expect(changes).not.toHaveBeenCalled()
})
