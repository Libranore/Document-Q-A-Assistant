import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const port = Number(process.env.WORKBENCH_BACKEND_PORT ?? 8088)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('WORKBENCH_BACKEND_PORT 无效')
const backend = 'http://127.0.0.1:' + port
const uuid = '[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}'
const project = '/api/projects/' + uuid
const teamPaths = new RegExp('^' + project + '(?:/accept|/members(?:/[a-zA-Z0-9_.%~-]+)?)?$')
const memberRemoval = new RegExp('^' + project + '/members[?]account=(?:[a-zA-Z0-9_.-]|%[a-fA-F0-9]{2})+$')
const summaryPaths = '^/api/workbench/(?:overview(?:[?].*)?|projects/' + uuid + '/tasks/' + uuid + '/summary(?:/access)?)$'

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
          const endpoint = path.split('?')[0]
          const allowed = path === '/api/account-session' ? ['GET', 'POST', 'DELETE']
            : path === '/api/projects' ? ['GET', 'POST']
            : memberRemoval.test(path) ? ['DELETE']
            : teamPaths.test(path) ? path.includes('/members/') ? ['DELETE']
              : path.endsWith('/accept') ? ['POST']
              : path.endsWith('/members') ? ['GET', 'POST']
              : ['PATCH']
            : path === '/api/gitlab' ? ['GET', 'DELETE']
            : endpoint === '/api/gitlab/authorize' || path === '/api/gitlab/token' ? ['POST']
            : ['GET']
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
      [memberRemoval.source]: { target: backend, changeOrigin: true },
      [teamPaths.source]: { target: backend, changeOrigin: true },
      [summaryPaths]: { target: backend, changeOrigin: true },
      // Register the dev server's /api/gitlab/callback as DELIVERY_OAUTH_REDIRECT_URI for local OAuth.
      '^/api/gitlab(?:/token|/(?:authorize|callback)(?:[?].*)?)?$': { target: backend, changeOrigin: true },
    },
  },
  test: { environment: 'jsdom', passWithNoTests: false },
}))
