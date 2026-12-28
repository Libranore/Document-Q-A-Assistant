import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const todosRead = new RegExp('^/api/workbench/todos(?:[?][a-zA-Z0-9=&.-]*)?$')
const uuid = '[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}'
const todoItem = new RegExp('^/api/workbench/todos/' + uuid + '/' + uuid + '$')
const summary = new RegExp('^/api/workbench/projects/' + uuid + '/tasks/' + uuid + '/summary(?:/access)?$')
const port = Number(process.env.WORKBENCH_BACKEND_PORT ?? 8088)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('WORKBENCH_BACKEND_PORT 无效')
const backend = 'http://127.0.0.1:' + port

export default defineConfig(({ command }) => ({
  base: '/workbench/',
  appType: 'mpa',
  define: { 'import.meta.env.LEGACY_ORIGIN': JSON.stringify(command === 'serve' ? backend : '') },
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  plugins: [react(), tailwindcss(), {
    name: 'workbench-routes',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = req.url ?? ''
        if (/^\/workbench\/p\/[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}(?:\?|$)/i.test(path)) {
          req.url = '/workbench/index.html'
        }
        if (path.startsWith('/api/')) {
          const origin = 'http://127.0.0.1:' + req.socket.localPort
          const allowed = path === '/api/account-session' ? ['GET', 'POST', 'DELETE']
            : todoItem.test(path) ? ['GET', 'POST'] : ['GET']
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
    proxy: {
      '^/api/(account-session|projects)$': { target: backend, changeOrigin: true },
      [todosRead.source]: { target: backend, changeOrigin: true },
      [todoItem.source]: { target: backend, changeOrigin: true },
      [summary.source]: { target: backend, changeOrigin: true },
    },
  },
  test: { environment: 'jsdom', passWithNoTests: false },
}))
