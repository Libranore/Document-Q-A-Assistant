// @vitest-environment node
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { Server } from 'node:net'
import { createServer as createViteServer } from 'vite'
import { expect, test, vi } from 'vitest'

function origin(server: Server) {
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('未监听测试端口')
  return 'http://127.0.0.1:' + address.port
}

test('Vite 转发历史下一页和会话代次，只允许同源读取及严格的分页参数', async () => {
  const history = '/api/projects/00000000-0000-0000-0000-000000000008/conversations?history=true'
  const calls: unknown[] = []
  const backend = createServer((req, res) => {
    calls.push([req.url, req.headers.origin, req.headers['x-session-generation']])
    if (req.url === history) res.setHeader('X-History-Next', '20')
    res.end(JSON.stringify([{ question: req.url === history ? '第一页' : '第二页' }]))
  })
  backend.listen(0, '127.0.0.1')
  await once(backend, 'listening')
  vi.stubEnv('WORKBENCH_BACKEND_PORT', new URL(origin(backend)).port)
  try {
    const vite = await createViteServer({
      server: { port: 0, strictPort: true, hmr: false, watch: null },
      optimizeDeps: { noDiscovery: true, include: [] }, logLevel: 'error',
    })
    try {
      await vite.listen()
      const base = origin(vite.httpServer!)
      const headers = { Origin: base, 'X-Session-Generation': 'test-generation' }
      const first = await fetch(base + history, { headers })
      expect(first.headers.get('X-History-Next')).toBe('20')
      expect(await first.json()).toEqual([{ question: '第一页' }])
      const next = history + '&offset=' + first.headers.get('X-History-Next')
      const second = await fetch(base + next, { headers })
      expect(second.status).toBe(200)
      expect(await second.json()).toEqual([{ question: '第二页' }])
      expect((await fetch(base + next, { headers: { Origin: 'https://outside.invalid' } })).status).toBe(403)
      expect((await fetch(base + next, { method: 'POST', headers })).status).toBe(403)
      for (const suffix of ['&offset=-1', '&offset=', '&offset=20&offset=40', '&offset=20&other=1'])
        expect((await fetch(base + history + suffix, { headers })).ok).toBe(false)
      expect(calls).toEqual([history, next].map(path => [path, origin(backend), 'test-generation']))
    } finally { await vite.close() }
  } finally {
    vi.unstubAllEnvs()
    backend.close()
  }
}, 15000)
