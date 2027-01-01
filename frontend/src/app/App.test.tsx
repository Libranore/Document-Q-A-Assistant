import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { App } from './App'

const session = { account: 'test-user', generation: 'login-1' }
const denied = () => new Response(null, { status: 401 })

beforeEach(() => {
  history.replaceState(null, '', '/workbench/')
  vi.stubGlobal('matchMedia', () => ({
    matches: false, addEventListener() {}, removeEventListener() {},
  }))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

test('错误密码保留可修正表单，登录成功后进入个人工作概览', async () => {
  let loggedIn = false
  vi.stubGlobal('fetch', async (url: string, request: RequestInit) => {
    if (url === '/api/account-session') {
      if (request.method === 'POST') {
        const input = JSON.parse(String(request.body))
        loggedIn = input.account === session.account && input.password === 'correct-password'
      }
      return loggedIn ? Response.json(session) : denied()
    }
    return loggedIn ? Response.json([]) : denied()
  })
  const user = userEvent.setup()
  render(<App />)
  await user.type(await screen.findByLabelText('账号'), session.account)
  const password = screen.getByLabelText('密码')
  await user.type(password, 'wrong-password{Enter}')
  expect(await screen.findByRole('alert')).toHaveTextContent('账号或密码')
  await user.clear(password)
  await user.type(password, 'correct-password{Enter}')
  expect(await screen.findByRole('heading', { name: '工作概览' })).toBeVisible()
})

const project = { id: 'de1345f1-550f-4751-b5dc-34cea88bb086', name: '合成项目', accepted: true, creator: 'test-user' }
const invite = { ...project, name: '尚未加入', id: '112d5144-fff5-41be-9e6a-32cea88bb086', accepted: false }

function signedIn() {
  vi.stubGlobal('fetch', async (url: string, request: RequestInit) => {
    if (url === '/api/account-session') return Response.json(session)
    if (url === '/api/projects' && new Headers(request.headers).get('X-Session-Generation') === session.generation)
      return Response.json([project, invite])
    return denied()
  })
}

test('待接受邀请单列，键盘切换仅列已加入项目，关闭弹窗还原焦点', async () => {
  signedIn()
  const user = userEvent.setup()
  render(<App />)
  expect(await screen.findByRole('heading', { name: '待接受邀请' })).toBeVisible()
  expect(screen.getByText(invite.name)).toBeVisible()
  const trigger = screen.getByRole('button', { name: '切换工作空间' })
  trigger.focus()
  await user.keyboard('{Enter}')
  const dialog = await screen.findByRole('dialog', { name: '切换工作空间' })
  expect(dialog).not.toHaveTextContent(invite.name)
  await user.keyboard('{Escape}')
  await waitFor(() => expect(trigger).toHaveFocus())
  await user.keyboard('{Enter}')
  await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: project.name }))
  expect(await screen.findByRole('heading', { name: '项目概览' })).toBeVisible()
  expect(location.pathname).toBe('/workbench/p/' + project.id)
})

test('深链不能绕过成员检查', async () => {
  signedIn()
  history.replaceState(null, '', '/workbench/p/' + invite.id)
  render(<App />)
  expect(await screen.findByRole('alert')).toHaveTextContent('无法访问该项目')
  expect(screen.queryByText(invite.name)).not.toBeInTheDocument()
})

test('退出立即遮蔽，后退也不重用旧项目', async () => {
  let loggedIn = true
  vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
    if (url === '/api/account-session') {
      if (options.method === 'DELETE' && new Headers(options.headers).get('X-Session-Generation') === session.generation)
        loggedIn = false
      return loggedIn ? Response.json(session) : denied()
    }
    return loggedIn ? Response.json([project]) : denied()
  })
  const user = userEvent.setup()
  render(<App />)
  await user.click(await screen.findByRole('button', { name: project.name }))
  await screen.findByRole('heading', { name: '项目概览' })
  await user.click(screen.getByRole('button', { name: '退出登录' }))
  expect(screen.queryByText(project.name)).not.toBeInTheDocument()
  expect(await screen.findByRole('heading', { name: '登录研据' })).toBeVisible()
  history.back()
  await waitFor(() => expect(location.pathname).toBe('/workbench/'))
  expect(screen.queryByText(project.name)).not.toBeInTheDocument()
})

test('读取项目时登录代次已变，重新核对身份', async () => {
  let current = session
  vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
    if (url === '/api/account-session') return Response.json(current)
    current = { account: 'new-account', generation: 'login-2' }
    return new Headers(options.headers).get('X-Session-Generation') === current.generation
      ? Response.json([]) : new Response(null, { status: 409 })
  })
  render(<App />)
  expect(await screen.findByText('new-account')).toBeVisible()
  expect(screen.queryByText(session.account)).not.toBeInTheDocument()
})

test('从历史缓存恢复前立即遮蔽，再次核验后移除已撤权项目', async () => {
  signedIn()
  render(<App />)
  await screen.findByRole('button', { name: project.name })
  fireEvent(window, new PageTransitionEvent('pagehide', { persisted: true }))
  expect(screen.queryByText(project.name)).not.toBeInTheDocument()
  vi.stubGlobal('fetch', async (url: string) => Response.json(url === '/api/account-session' ? session : []))
  fireEvent(window, new PageTransitionEvent('pageshow', { persisted: true }))
  await screen.findByRole('heading', { name: '工作概览' })
  expect(screen.queryByText(project.name)).not.toBeInTheDocument()
})

test('键盘循环三种主题，导航收起与展开后保留键盘焦点', async () => {
  signedIn()
  const user = userEvent.setup()
  render(<App />)
  const toggle = await screen.findByRole('button', { name: '切换主题' })
  toggle.focus()
  for (const mode of ['浅色', '深色', '跟随系统']) {
    await user.keyboard('{Enter}')
    expect(document.documentElement).toHaveAttribute('data-theme', mode)
    expect(toggle).toHaveFocus()
  }
  await user.click(screen.getByRole('button', { name: '收起导航' }))
  expect(screen.getByRole('button', { name: '打开导航' })).toHaveFocus()
  await user.keyboard('{Enter}')
  expect(screen.getByRole('button', { name: '收起导航' })).toHaveFocus()
})

test('跨标签收到的失效信号不提供身份，退出失败保持遮蔽', async () => {
  signedIn()
  const user = userEvent.setup()
  render(<App />)
  const channel = new BroadcastChannel('workbench-session')
  await screen.findByRole('button', { name: project.name })
  vi.stubGlobal('fetch', async (url: string, request: RequestInit) => {
    if (request.method === 'DELETE') return new Response(null, { status: 503 })
    return Response.json(url === '/api/account-session' ? { account: 'next-user', generation: 'login-5' } : [])
  })
  channel.postMessage('invalidate')
  expect(await screen.findByText('next-user')).toBeVisible()
  channel.close()
  expect(screen.queryByText(project.name)).not.toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: '退出登录' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('未能确认退出')
  expect(screen.queryByText('next-user')).not.toBeInTheDocument()
})

test('同一登录代次切回页面后保留主题和折叠状态', async () => {
  signedIn()
  const user = userEvent.setup()
  render(<App />)
  await user.click(await screen.findByRole('button', { name: '切换主题' }))
  await user.click(screen.getByRole('button', { name: '收起导航' }))
  fireEvent(window, new PageTransitionEvent('pagehide', { persisted: true }))
  fireEvent(window, new PageTransitionEvent('pageshow', { persisted: true }))
  await screen.findByRole('heading', { name: '工作概览' })
  expect(document.documentElement).toHaveAttribute('data-theme', '浅色')
  expect(screen.getByRole('button', { name: '打开导航' })).toBeVisible()
})

test('快捷入口跳过输入法、按键重复和表单，返回时还原光标并只列已加入的项目', async () => {
  signedIn()
  const user = userEvent.setup()
  render(<App />)
  const prior = await screen.findByRole('button', { name: '退出登录' })
  prior.focus()
  const key = { key: 'k', ctrlKey: true }
  fireEvent.keyDown(prior, { ...key, isComposing: true })
  fireEvent.keyDown(prior, { ...key, keyCode: 229 })
  fireEvent.keyDown(prior, { ...key, repeat: true })
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.keyDown(prior, key)
  const panel = within(await screen.findByRole('dialog', { name: '全局搜索' }))
  await user.type(panel.getByRole('searchbox'), '待办')
  await user.click(panel.getByRole('button', { name: '新建待办' }))
  const destination = panel.getByLabelText('目标空间')
  expect(destination).toHaveFocus()
  expect(destination).toHaveValue('')
  expect(destination).toHaveTextContent(project.name)
  expect(destination).not.toHaveTextContent(invite.name)
  const title = panel.getByLabelText('待办标题') as HTMLInputElement
  await user.type(title, '保留原光标')
  title.setSelectionRange(1, 3)
  fireEvent.keyDown(title, key)
  expect(title).toHaveFocus()
  expect([title.selectionStart, title.selectionEnd]).toEqual([1, 3])
  await user.click(panel.getByRole('button', { name: '返回快捷操作' }))
  await waitFor(() => expect(panel.getByRole('searchbox')).toHaveFocus())
  expect(panel.getByRole('searchbox')).toHaveValue('待办')
  await user.keyboard('{Escape}')
  await waitFor(() => expect(prior).toHaveFocus())
})
