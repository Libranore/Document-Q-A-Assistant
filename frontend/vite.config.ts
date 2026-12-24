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

const objectId = '[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}'
const version = '/versions/[1-9][0-9]*'
const personal = '/api/manuals/' + objectId
const library = '/api/projects/' + objectId
const document = library + '/documents/' + objectId
const libraryRoutes = [
  { path: '/api/manuals|' + library + '/(?:folders|documents)|' + document + '/versions', methods: ['GET', 'POST'] },
  { path: personal + version + '/source|' + document + version, methods: ['GET'] },
  { path: personal + '(?:/versions|' + version + '/(?:archive|retry))|' + library + '/shares', methods: ['POST'] },
  { path: document + '/folder', methods: ['PUT'] },
].map(route => ({ ...route, pattern: new RegExp('^(?:' + route.path + ')$') }))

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
    config() {
      const proxy = Object.fromEntries(libraryRoutes.map(({ pattern }) =>
        [pattern.source, { target: backend, changeOrigin: true }]))
      return { server: { proxy } }
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = req.url ?? ''
        const libraryRoute = libraryRoutes.find(route => route.pattern.test(path))
        if (libraryRoute) {
          const local = '127.0.0.1:' + req.socket.localPort
          if (req.headers.host !== local || !libraryRoute.methods.includes(req.method ?? '') ||
              (req.method !== 'GET' || req.headers.origin) && req.headers.origin !== 'http://' + local) {
            res.writeHead(403).end()
            return
          }
          if (req.headers.origin) req.headers.origin = backend
          next()
          return
        }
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
    proxy: {
      '^/api/(account-session|projects)$': { target: backend, changeOrigin: true },
      '^/api/projects/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/decision-review(?:[?].*)?$': { target: backend, changeOrigin: true },
    },
  },
  test: { environment: 'jsdom', passWithNoTests: false },
}))
