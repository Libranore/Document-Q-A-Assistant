import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, test, vi } from 'vitest'
import { App } from '@/app/App'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

test('重试旧版本不会改变可提问版本，按键打开指定版原文并返回原位置', async () => {
  history.replaceState(null, '', '/workbench/')
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  const versions = [
    { number: 2, filename: '新版.md', status: 'READY' },
    { number: 1, filename: '首版.md', status: 'FAILED' },
  ]
  let retries = 0
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === '/api/account-session') return Response.json({ account: 'lib-user', generation: 'one' })
    if (new Headers(init.headers).get('X-Session-Generation') !== 'one') return new Response(null, { status: 409 })
    if (url === '/api/projects') return Response.json([])
    const manual = { id: 'm', filename: '首版.md', latestAvailableVersion: versions[0], versions, manageableVersions: [1] }
    if (url === '/api/manuals') return Response.json([manual])
    if (url === '/api/manuals/m/versions/1/retry' && init.method === 'POST') {
      retries++
      versions[1].status = 'READY'
      return Response.json(manual)
    }
    if (url === '/api/manuals/m/versions/1/source') return Response.json({ text: '首版正文' })
    return new Response(null, { status: 404 })
  })
  const user = userEvent.setup()
  render(<App />)
  await user.click(await screen.findByRole('link', { name: '个人资料' }))
  await user.click(await screen.findByRole('button', { name: '版本记录' }))
  await user.click(await screen.findByRole('button', { name: '重试 V1' }))
  const source = await screen.findByRole('button', { name: '查看 V1 原文' })
  expect(retries).toBe(1)
  expect(screen.getByText('默认提问 V2')).toBeVisible()
  source.focus()
  await user.keyboard('{Enter}')
  const reader = await screen.findByRole('dialog')
  expect(await within(reader).findByText('首版正文')).toBeVisible()
  await user.keyboard('{Escape}')
  expect(source).toHaveFocus()
})
