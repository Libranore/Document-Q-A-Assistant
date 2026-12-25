import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, test, vi } from 'vitest'
import { App } from '@/app/App'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

test('空项目可跳过引导，键盘关闭创建表单后还原焦点', async () => {
  history.replaceState(null, '', '/workbench/')
  vi.stubGlobal('matchMedia', () => ({
    matches: false, addEventListener() {}, removeEventListener() {},
  }))
  vi.stubGlobal('fetch', async (url: string) => Response.json(url === '/api/account-session'
    ? { account: 'new-user', generation: 'login-1' } : []))
  const user = userEvent.setup()
  render(<App />)
  expect(await screen.findByRole('link', { name: '跳过引导，前往个人资料' })).toHaveAttribute('href', expect.stringMatching(/^(http:\/\/127\.0\.0\.1:\d+)?\/\?library$/))
  const trigger = screen.getByRole('button', { name: '创建项目' })
  trigger.focus()
  await user.keyboard('{Enter}')
  await waitFor(() => expect(screen.getByLabelText('项目名称')).toHaveFocus())
  await user.keyboard('{Escape}')
  await waitFor(() => expect(trigger).toHaveFocus())
})
