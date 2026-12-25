import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { test, afterEach, expect, vi } from 'vitest'
import { Repositories } from './Repositories'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

test('成员只能重试本人的同步，状态复核失败时清除旧路径，键盘关闭并返回入口', async () => {
  const user = userEvent.setup()
  const writes: string[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    expect(new Headers(init.headers).get('X-Session-Generation')).toBe('login')
    if (init.method === 'POST') {
      writes.push(url)
      expect(JSON.parse(String(init.body))).toMatchObject({ revision: '7', instance: 'https://git.example' })
      return Response.json({})
    }
    if (writes.length) return new Response(null, { status: 403 })
    return Response.json({ instance: 'https://git.example', revision: '7', partial: true, authorized: true,
      repositories: [{ id: '21', path: 'team/pay', connected: false, lastSuccess: '2026-01-01T00:00:00Z' }] })
  })
  render(<Repositories project={{ id: 'p', name: '交付', creator: 'owner', accepted: true, membershipRevision: 'initial' }}
    identity={{ account: 'member', generation: 'login' }} />)
  const trigger = screen.getByRole('button', { name: '仓库与同步' })
  await user.tab()
  await user.keyboard('{Enter}')
  const dialog = within(await screen.findByRole('dialog'))
  expect(await dialog.findByText('team/pay')).toBeVisible()
  expect(dialog.queryByText('关联仓库')).toBeNull()
  expect(dialog.queryByText('解除关联')).toBeNull()
  await user.click(dialog.getByRole('button', { name: '重试同步' }))
  expect(await dialog.findByRole('alert')).toBeVisible()
  expect(screen.queryByText('team/pay')).toBeNull()
  expect(writes).toEqual(['/api/projects/p/repository-coverage/sync'])
  await user.keyboard('{Escape}')
  expect(trigger).toHaveFocus()
})
