import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { createServer as vite } from '../target/workbench-build/node_modules/vite/dist/node/index.js'
import { fileURLToPath } from 'node:url'

test('开发代理只转发受支持的历史关联请求', async () => {
  const backend = createServer((req, res) => res.end(req.method + ' ' + req.url))
  await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve))
  process.env.WORKBENCH_BACKEND_PORT = String(backend.address().port)
  let app
  try {
    app = await vite({ root: fileURLToPath(new URL('../target/workbench-build/', import.meta.url)),
      server: { host: '127.0.0.1', port: 0, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true, include: [] }, logLevel: 'error' })
    await app.listen()
    const origin = 'http://127.0.0.1:' + app.httpServer.address().port
    for (const base of ['/api', '/api/projects/' + randomUUID()]) {
      const path = base + '/conversations/' + randomUUID() + '/reference'
      for (const method of ['GET', 'POST', 'DELETE']) {
        const res = await fetch(origin + path, { method, headers: { origin } })
        assert.equal(await res.text(), method + ' ' + path)
      }
      assert.equal((await fetch(origin + path, { method: 'POST', headers: { origin: 'https://outside.invalid' } })).status, 403)
      assert.equal((await fetch(origin + path, { method: 'PUT', headers: { origin } })).status, 403)
    }
  } finally {
    await app?.close()
    backend.close()
  }
})
