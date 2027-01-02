import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const readCoverage = /^\/api\/projects\/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\/repository-coverage(?:\/choices)?$/
const writeCoverage = /^\/api\/projects\/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\/repository-coverage\/(?:associate|detach|sync|background)$/
const port = Number(process.env.WORKBENCH_BACKEND_PORT ?? 8088)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('WORKBENCH_BACKEND_PORT 无效')
const backend = 'http://127.0.0.1:' + port
const uuid = '[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}'
const project = '/api/projects/' + uuid
const teamPaths = new RegExp('^' + project + '(?:/accept|/members(?:/[a-zA-Z0-9_.%~-]+)?)?$')

const objectId = '[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}'
const version = '/versions/[1-9][0-9]*'
const personal = '/api/manuals/' + objectId
const library = '/api/projects/' + objectId
const document = library + '/documents/' + objectId
const conversation = library + '/conversations/' + objectId
const libraryRoutes = [
  { path: '/api/workbench/recent', methods: ['GET', 'POST'] },
  { path: '/api/workbench/recent/' + uuid, methods: ['GET'] },
  { path: '/api/workbench/search(?:/open|/handoff)?', methods: ['POST'] },
  { path: library + '/decision-review(?:[?].*)?', methods: ['GET'] },
  { path: library + '/tasks(?:/sources|/' + objectId + '/scope)?', methods: ['GET'] },
  { path: library + '/tasks/(?:drafts|' + objectId + '/(?:start|copy))', methods: ['POST'] },
  { path: library + '/tasks/' + objectId + '/draft', methods: ['PUT'] },
  { path: '/api/workbench/activity(?:[?][a-zA-Z0-9=&.-]*)?', methods: ['GET'] },
  { path: '/api/workbench/updates', methods: ['POST'] },
  { path: '/api/workbench/activity/seen', methods: ['POST'] },
  { path: '/api/workbench/notifications(?:[?][a-zA-Z0-9=&.-]*)?', methods: ['GET'] },
  { path: '/api/workbench/notifications/(?:read|snooze|restore)', methods: ['POST'] },
  { path: '/api/workbench/(?:answer-detail|preferences)', methods: ['GET', 'POST'] },
  { path: '/api/workbench/follows', methods: ['GET', 'POST'] },
  { path: '/api/workbench/jobs', methods: ['GET'] },
  { path: '/api/workbench/jobs/documents', methods: ['GET', 'POST'] },
  { path: '/api/workbench/jobs/' + uuid + '/(?:cancel|retry)', methods: ['POST'] },
  { path: '/api/workbench/briefs/' + uuid + '/cancel', methods: ['POST'] },
  { path: '/api/workbench/briefs/current[?]window=(?:today|week)(?:&topic=(?:summary|changes))?(?:&project=' + uuid + ')?', methods: ['GET'] },
  { path: '/api/workbench/briefs/refresh', methods: ['POST'] },
  { path: '/api/workbench/briefs/' + uuid, methods: ['GET'] },
  { path: '/api/workbench/personal-todos', methods: ['POST'] },
  { path: '/api/workbench/personal-todos/' + uuid, methods: ['PATCH'] },
  { path: '/api/workbench/todos(?:[?][a-zA-Z0-9=&.-]*)?', methods: ['GET'] },
  { path: '/api/workbench/todos/pin', methods: ['POST'] },
  { path: '/api/workbench/todos/[a-f0-9-]{36}/[a-f0-9-]{36}', methods: ['POST'] },
  { path: '/api/workbench/projects/[a-f0-9-]{36}/responsibility', methods: ['GET'] },
  { path: '/api/projects/[a-f0-9-]{36}/tasks/[a-f0-9-]{36}/(transfer|cancel)', methods: ['POST'] },
  { path: '(?:/api/conversations/' + objectId + '|' + conversation + ')/organization', methods: ['POST'] },
  { path: '/api/conversations/' + objectId + '|' + conversation, methods: ['DELETE'] },
  { path: '/api/conversations(?:/' + objectId + ')?|' + personal + version + '/source/[0-9]+', methods: ['GET'] },
  { path: library + '/(?:materials|repositories|conversations(?:[?]history=true(?:&offset=[1-9][0-9]{0,8})?)?)', methods: ['GET'] },
  { path: conversation + '(?:/events|/evidence/[a-f0-9]{64}(?:[?]expand=true)?)?', methods: ['GET'] },
  { path: library + '/questions/prepare', methods: ['POST'] },
  { path: '/api/questions|' + library + '/questions(?:/selected)?[?]background=true|' + conversation + '/(?:resume|stop|retry)', methods: ['POST'] },
  { path: '/api/conversations/' + objectId + '/turns/' + objectId + '/stop', methods: ['POST'] },
  { path: '/api/manuals|' + library + '/(?:folders|documents)|' + document + '/versions', methods: ['GET', 'POST'] },
  { path: personal + version + '/source|' + document + version, methods: ['GET'] },
  { path: personal + '(?:/versions|' + version + '/(?:archive|retry))|' + library + '/shares', methods: ['POST'] },
  { path: document + '/folder', methods: ['PUT'] },
].map(route => ({ ...route, pattern: new RegExp('^(?:' + route.path + ')$') }))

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
    name: 'repository-coverage',
    config() {
      return { server: { proxy: {
        [readCoverage.source]: { target: backend, changeOrigin: true },
        [writeCoverage.source]: { target: backend, changeOrigin: true },
      } } }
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
        if (readCoverage.test(path) || writeCoverage.test(path)) {
          const local = '127.0.0.1:' + req.socket.localPort
          if (req.headers.host !== local || req.method !== (writeCoverage.test(path) ? 'POST' : 'GET') ||
              (req.method !== 'GET' || req.headers.origin) && req.headers.origin !== 'http://' + local) {
            res.writeHead(403).end()
            return
          }
          if (req.headers.origin) req.headers.origin = backend
          next()
          return
        }
        if (path.startsWith('/api/')) {
          const origin = 'http://127.0.0.1:' + req.socket.localPort
          const endpoint = path.split('?')[0]
          const allowed = path === '/api/account-session' ? ['GET', 'POST', 'DELETE']
            : commands.test(path) ? ['POST']
            : path === '/api/projects' ? ['GET', 'POST']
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
      [teamPaths.source]: { target: backend, changeOrigin: true },
      [previews.source]: { target: backend, changeOrigin: true },
      [commands.source]: { target: backend, changeOrigin: true },
      // Register the dev server's /api/gitlab/callback as DELIVERY_OAUTH_REDIRECT_URI for local OAuth.
      '^/api/gitlab(?:/token|/(?:authorize|callback)(?:[?].*)?)?$': { target: backend, changeOrigin: true },
    },
  },
  test: { environment: 'jsdom', passWithNoTests: false },
}))
