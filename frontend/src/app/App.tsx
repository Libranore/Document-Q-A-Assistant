import { useEffect, useState } from 'react'
import { flushSync } from 'react-dom'
import { BrowserRouter } from 'react-router'
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { identity, legacy, logout, RequestError } from '@/transport/api'
import { Button } from '@/ui/button'
import { Login } from './Login'
import { ViewProvider, type Preferences } from './session'
import { Shell } from './Shell'

function newClient() {
  return new QueryClient({
    defaultOptions: { queries: {
      retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false,
      gcTime: 0, networkMode: 'always',
    } },
  })
}

type Gate = 'check' | 'hidden' | 'exiting' | 'failed'

export function App() {
  const [preferences] = useState<Preferences>(() => ({}))
  const [client, setClient] = useState(newClient)
  const [epoch, setEpoch] = useState(0)
  const [gate, setGate] = useState<Gate>('check')
  const [channel] = useState(() =>
    typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('workbench-session'))

  // Unmount every protected observer and drop pending reads before another identity can render.
  function replaceSession(next: Gate = 'check') {
    client.clear()
    setClient(newClient())
    setEpoch(previous => previous + 1)
    setGate(next)
  }

  useEffect(() => () => channel?.close(), [channel])
  useEffect(() => {
    function hide() {
      if (gate === 'check') flushSync(() => replaceSession('hidden'))
    }
    function refresh() {
      if (gate !== 'exiting' && gate !== 'failed') flushSync(() => replaceSession())
    }
    function restore(event: PageTransitionEvent) {
      if (event.persisted) refresh()
    }
    function foreground() {
      if (document.visibilityState === 'hidden') hide()
      else if (gate === 'hidden' || client.getQueryData(['identity'])) refresh()
    }
    channel?.addEventListener('message', refresh)
    window.addEventListener('pagehide', hide)
    window.addEventListener('pageshow', restore)
    document.addEventListener('visibilitychange', foreground)
    return () => {
      channel?.removeEventListener('message', refresh)
      window.removeEventListener('pagehide', hide)
      window.removeEventListener('pageshow', restore)
      document.removeEventListener('visibilitychange', foreground)
    }
  }, [channel, client, gate])

  async function exit(generation: string) {
    replaceSession('exiting')
    try {
      await logout(generation)
      channel?.postMessage('invalidate')
      history.replaceState(null, '', '/workbench/')
      setGate('check')
    } catch (error) {
      const stale = error instanceof RequestError && [401, 409].includes(error.status)
      setGate(stale ? 'check' : 'failed')
    }
  }

  if (gate === 'failed') return (
    <div role="alert">未能确认退出。<Button onClick={() => replaceSession()}>重新核对登录状态</Button></div>
  )
  if (gate !== 'check') return <p role="status">正在核对登录状态…</p>
  return (
    <QueryClientProvider client={client}>
      <Entry key={epoch} preferences={preferences} notifyTabs={() => channel?.postMessage('invalidate')}
        onLogin={() => { channel?.postMessage('invalidate'); replaceSession() }}
        onExit={exit} onChange={replaceSession} />
    </QueryClientProvider>
  )
}

function Entry({ onLogin, onExit, onChange, preferences, notifyTabs }: {
  notifyTabs: () => void
  preferences: Preferences
  onLogin: () => void; onExit: (generation: string) => void; onChange: () => void
}) {
  const session = useQuery({ queryKey: ['identity'], queryFn: ({ signal }) => identity(signal) })
  if (session.isPending) return <p role="status">正在核对登录状态…</p>
  if (session.isError) {
    if (session.error instanceof RequestError && session.error.status === 404)
      return <a href={legacy('/?library')}>打开个人手册</a>
    return <div role="alert">无法核对登录状态。<Button onClick={() => session.refetch()}>重试</Button></div>
  }
  if (!session.data) return <Login onSuccess={onLogin} />
  const account = session.data
  return (
    <BrowserRouter basename="/workbench">
      <ViewProvider key={account.generation} generation={account.generation} preferences={preferences} notifyTabs={notifyTabs}>
        <Shell identity={account} onExit={() => onExit(account.generation)} onChange={onChange} />
      </ViewProvider>
    </BrowserRouter>
  )
}
