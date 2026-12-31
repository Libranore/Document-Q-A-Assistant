import { once } from 'node:events'
import { createServer as backend } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, test } from '@playwright/test'

test('开发代理只允许同源按账号移除成员，原样传递确认信息', async () => {
  // Exercise the exact Vite config and dependencies staged by mvn package.
  const root = resolve('target/workbench-build')
  const vite = createRequire(import.meta.url).resolve('vite', { paths: [root] })
  const { createServer } = await import(pathToFileURL(vite).href)
  const received = []
  const api = backend((req, res) => {
    received.push({ url: req.url, headers: req.headers })
    res.writeHead(204).end()
  })
  api.listen(0, '127.0.0.1')
  await once(api, 'listening')
  const previous = process.env.WORKBENCH_BACKEND_PORT
  process.env.WORKBENCH_BACKEND_PORT = String(api.address().port)
  try {
    const server = await createServer({ root, server: { port: 0, hmr: false }, optimizeDeps: { noDiscovery: true } })
    try {
      await server.listen()
      const origin = 'http://127.0.0.1:' + server.httpServer.address().port
      const path = '/api/projects/12345678-abcd-1234-1234-123456789abc/members'
      const remove = (suffix, source = origin, method = 'DELETE') =>
        fetch(origin + path + suffix, { method, headers: {
          origin: source, 'X-Membership-Revision': '42', 'X-Expected-Accepted': 'true',
        } })
      for (const suffix of ['?account=member', '?account=..', '?account=%E7%94%A8%E6%88%B7', '/accept', '/members']) {
        expect((await remove(suffix)).status).toBe(204)
        expect(received.at(-1)).toMatchObject({ url: path + suffix, headers: {
          'x-membership-revision': '42', 'x-expected-accepted': 'true',
        } })
      }
      expect((await remove('?account=member', 'https://other.invalid')).status).toBe(403)
      expect((await remove('?account=member', origin, 'POST')).status).toBe(403)
      expect((await remove('?account=member&account=other')).status).toBe(403)
      expect(received).toHaveLength(5)
    } finally {
      await server.close()
    }
  } finally {
    if (previous === undefined) delete process.env.WORKBENCH_BACKEND_PORT
    else process.env.WORKBENCH_BACKEND_PORT = previous
    api.close()
  }
})
