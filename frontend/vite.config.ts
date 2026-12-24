import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const taskId = '[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}'
const tasks = '^/api/projects/' + taskId + '/tasks'
const draftRoutes = [
  { method: 'GET', path: new RegExp(tasks + '(?:/sources|/' + taskId + '/scope)?$') },
  { method: 'POST', path: new RegExp(tasks + '/(?:drafts|' + taskId + '/(?:start|copy))$') },
  { method: 'PUT', path: new RegExp(tasks + '/' + taskId + '/draft$') },
]
const port = Number(process.env.WORKBENCH_BACKEND_PORT ?? 8088)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('WORKBENCH_BACKEND_PORT 无效')
const backend = 'http://127.0.0.1:' + port

export default defineConfig(({ command }) => ({
  base: '/workbench/',
  appType: 'mpa',
  define: { 'import.meta.env.LEGACY_ORIGIN': JSON.stringify(command === 'serve' ? backend : '') },
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  plugins: [react(), tailwindcss(), {
    name: 'draft-routes',
    config() {
      return { server: { proxy: Object.fromEntries(draftRoutes.map(({ path }) =>
        [path.source, { target: backend, changeOrigin: true }])) } }
    },
  }, {
    name: 'workbench-routes',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = req.url ?? ''
        if (/^\/workbench\/p\/[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}(?:\?|$)/i.test(path)) {
          req.url = '/workbench/index.html'
        }
        if (path.startsWith('/api/')) {
          const origin = 'http://127.0.0.1:' + req.socket.localPort
          const draft = draftRoutes.find(route => route.path.test(path))
          const allowed = path === '/api/account-session' ? ['GET', 'POST', 'DELETE'] : [draft?.method ?? 'GET']
          if (req.headers.host !== origin.slice(7) || !allowed.includes(req.method ?? '') ||
              (req.method !== 'GET' || req.headers.origin) && req.headers.origin !== origin) {
            res.writeHead(403).end()
            return
          }
          if (req.headers.origin) req.headers.origin = backend
        }
        next()
      })
    },
  }],
  server: {
    host: '127.0.0.1',
    cors: false,
    proxy: { '^/api/(account-session|projects)$': { target: backend, changeOrigin: true } },
  },
  test: { environment: 'jsdom', passWithNoTests: false },
}))
