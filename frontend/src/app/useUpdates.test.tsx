import { act, cleanup, render } from '@testing-library/react'
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { afterEach, expect, test, vi } from 'vitest'
import { useUpdates } from './useUpdates'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const key = ['login', 'todos']
function List({ project }: { project?: string }) {
  useUpdates('login', project)
  useQuery({ queryKey: key, meta: { live: 'todos' }, initialData: 'initial', staleTime: Infinity })
  return null
}
function setup() {
  vi.useFakeTimers()
  const client = new QueryClient()
  const app = (id?: string) => <QueryClientProvider client={client}><List project={id} /></QueryClientProvider>
  const view = render(app())
  return { client, switchProject: () => view.rerender(app('next')) }
}
const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
const change = () => Response.json({ todos: { revision: 'r1', value: 'server' } })

test('失败延长间隔至四秒，成功后恢复两秒并发送已知版本', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(change()).mockResolvedValueOnce(Response.json({}))
  vi.stubGlobal('fetch', fetch)
  const { client } = setup()
  await tick(5999)
  expect(fetch).toHaveBeenCalledTimes(1)
  await tick(1)
  expect(client.getQueryData(key)).toBe('server')
  await tick(2000)
  expect(fetch).toHaveBeenCalledTimes(3)
  expect(JSON.parse(fetch.mock.calls[2][1].body).known).toEqual({ todos: 'r1' })
})

test('慢响应不重叠，不能覆盖本地更新或回填切换后的空间', async () => {
  let finish: (response: Response) => void
  const fetch = vi.fn(() => new Promise<Response>(resolve => { finish = resolve }))
  vi.stubGlobal('fetch', fetch)
  const { client, switchProject } = setup()
  await tick(9000)
  expect(fetch).toHaveBeenCalledTimes(1)
  client.setQueryData(key, 'local')
  finish!(change())
  await tick(2000)
  expect(client.getQueryData(key)).toBe('local')
  expect(fetch).toHaveBeenCalledTimes(2)
  switchProject()
  finish!(change())
  await tick(1)
  expect(client.getQueryData(key)).toBe('local')
})
