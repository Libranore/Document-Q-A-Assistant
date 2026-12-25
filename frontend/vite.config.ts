import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const port = Number(process.env.WORKBENCH_BACKEND_PORT ?? 8088)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('WORKBENCH_BACKEND_PORT 无效')
const backend = 'http://127.0.0.1:' + port

const id = '[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}'
const task = '/api/workbench/projects/' + id + '/tasks/' + id
const cursor = 'cursor=' + id + '[.][a-f0-9]{64}'
const overview = '/api/workbench/overview(?:[?](?:project=' + id + '(?:&' + cursor + ')?|' + cursor + '))?'
const previews = new RegExp('^(?:' + overview + '|' + task + '/(?:summary(?:/access)?|report/access))$')
const commands = new RegExp('^' + task + '/(?:report|read|complete)$')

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
            : commands.test(path) ? ['POST'] : ['GET']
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
      [previews.source]: { target: backend, changeOrigin: true },
      [commands.source]: { target: backend, changeOrigin: true },
    },
  },
  test: { environment: 'jsdom', passWithNoTests: false },
}))
