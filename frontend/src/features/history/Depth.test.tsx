import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, expect, test, vi } from 'vitest'
import { ProjectHistory } from './Project'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

test('深度先核对范围，缩小和取消都不提交，改快速保留问题和仓库', async () => {
  const asks: unknown[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method === 'POST') asks.push(JSON.parse(String(init.body)))
    return Response.json(url.endsWith('/repositories') ? { repositories: [{ id: 21, path: 'team/pay' }] } : [])
  })
  render(<QueryClientProvider client={new QueryClient()}>
    <ProjectHistory identity={{ generation: 'g1', account: 'reader' }}
      project={{ id: 'p1', name: '支付', creator: 'author', accepted: true, membershipRevision: 'initial' }} />
  </QueryClientProvider>)
  const user = userEvent.setup()
  const click = (name: string) => user.click(screen.getByRole('button', { name }))
  await user.type(screen.getByLabelText('你的问题'), '能交付吗？')
  await user.selectOptions(screen.getByLabelText('调查深度'), '深度')
  await click('发送问题')
  expect(screen.getByRole('dialog')).toHaveTextContent('未知')
  await click('缩小范围')
  await user.selectOptions(screen.getByLabelText('问答仓库'), 'team/pay')
  await click('发送问题')
  expect(screen.getByRole('dialog')).toHaveTextContent('team/pay')
  await click('取消')
  expect(asks).toHaveLength(0)
  await click('发送问题')
  await click('改用快速')
  expect(asks).toMatchObject([{ question: '能交付吗？', depth: 'quick', scope: { repositoryId: 21 } }])
})
