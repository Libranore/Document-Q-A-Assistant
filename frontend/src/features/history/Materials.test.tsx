import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, expect, test, vi } from 'vitest'
import { ProjectHistory } from './Project'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const identity = { generation: 'g1', account: 'reader' }
const project = { id: 'p1', name: '支付', creator: 'author', accepted: true, membershipRevision: 'r' }
const item = { document: 'd1', version: 3 }
const option = { item, label: '支付重试.md · V3', group: '补充', reason: '项目共享文档' }

function open(handler: (body: unknown) => Response) {
  const requests: string[] = []
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    if (url === '/api/workbench/recommendations') {
      expect(init.method).toBe('POST')
      expect(init.cache).toBe('no-store')
      expect(new Headers(init.headers).get('X-Session-Generation')).toBe('g1')
      requests.push(String(init.body))
      return handler(JSON.parse(String(init.body)))
    }
    if (url.endsWith('/repositories')) return Response.json({ repositories: [] })
    if (url.endsWith('/documents')) return Response.json([{ id: 'd1' }])
    if (url.endsWith('/d1/versions')) return Response.json([{ number: 3, filename: '支付重试.md' }])
    return Response.json([])
  })
  render(<QueryClientProvider client={new QueryClient()}>
    <ProjectHistory identity={identity} project={project} />
  </QueryClientProvider>)
  return { user: userEvent.setup(), requests }
}

test('主动打开推荐才查询，草稿只在浏览器内匹配，勾选后仍与实际引用区分', async () => {
  const { user, requests } = open(() => Response.json({ items: [option] }))
  const field = screen.getByLabelText('你的问题')
  await user.type(field, '未发内容 支付重试')
  expect(requests).toHaveLength(0)
  await user.click(screen.getByText('选择参考资料'))
  expect(await screen.findByText('直接相关')).toBeVisible()
  expect(screen.getByText(/本地草稿/)).toBeVisible()
  await user.type(field, ' xyz')
  expect(requests).toEqual([JSON.stringify({ project: 'p1' })])
  await user.click(screen.getByRole('checkbox', { name: option.label }))
  expect(await screen.findByText(/已选 1 项/)).toBeVisible()
  expect(screen.queryByText(/实际引用 · 1/)).toBeNull()
  expect(requests.join('')).not.toContain('未发内容')
})
