import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, test, vi } from 'vitest'
import { Feedback } from './Feedback'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

test('反馈以键盘取消时不提交，不保留私人说明或查询资料', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const user = userEvent.setup()
  render(<Feedback generation="s" project="p" turn="t" />)
  await user.tab()
  await user.keyboard('{Enter}')
  expect(screen.getByRole('dialog')).toHaveTextContent('点赞')
  await user.type(screen.getByLabelText('补充说明'), '只写在草稿中')
  await user.keyboard('{Escape}')
  expect(screen.getByRole('button', { name: '点赞' })).toHaveFocus()
  await user.click(screen.getByRole('button', { name: '点踩' }))
  expect(screen.getByLabelText('补充说明')).toHaveValue('')
  expect(fetch).not.toHaveBeenCalled()
})
