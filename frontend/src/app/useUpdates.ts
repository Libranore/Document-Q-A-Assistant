import { useLayoutEffect, useState } from 'react'
import { useQueryClient, type Query } from '@tanstack/react-query'
import { request, RequestError } from '@/transport/api'

type Change = { revision: string; value: unknown } | { error: number }
type Revision = { count: number; revision: string }
const interval = 2000

// Only mounted projections participate. Explicit reads and writes retain their own
// query functions, so they never wait for the next background round trip.
export function useUpdates(generation: string, project?: string) {
  const client = useQueryClient()
  const [notice, setNotice] = useState('')
  useLayoutEffect(() => {
    const revisions = new WeakMap<Query, Revision>()
    const cache = client.getQueryCache()
    let timer: number
    let pending: AbortController | undefined
    let failures = 0
    let focus: HTMLElement | null = null
    function stop() {
      clearTimeout(timer)
      pending?.abort()
    }
    function reveal() {
      document.body.style.removeProperty('visibility')
      if (focus?.isConnected && document.activeElement === document.body) focus.focus({ preventScroll: true })
      focus = null
    }
    async function poll(resuming = false) {
      const controller = new AbortController()
      const { signal } = controller
      pending = controller
      const snapshots = new Map<Query, Query['state']>()
      try {
        if (resuming) {
          await client.refetchQueries({ type: 'active', predicate: q =>
            q.queryKey[0] === 'report-access' || q.queryKey[1] === 'recent' ||
            ['projects', 'source', 'summary-access'].includes(String(q.queryKey[2])) },
            { throwOnError: true })
          if (signal.aborted) return
        }
        const known: Record<string, string> = {}
        const body: Record<string, unknown> = { known }
        const targets = cache.findAll({ type: 'active', fetchStatus: 'idle',
          predicate: q => q.queryKey[0] === generation && !!q.meta?.live,
        }).map(query => {
          const name = String(query.meta?.live)
          const state = query.state
          snapshots.set(query, state)
          const saved = revisions.get(query)
          if (saved?.count === state.dataUpdateCount && state.status === 'success') known[name] = saved.revision
          body[name] = query.meta?.params ?? {}
          return { query, name, state }
        })
        if (!targets.length) return
        const response = await request('/api/workbench/updates', {
          method: 'POST', signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]), headers: { 'X-Session-Generation': generation, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
        const changes: Record<string, Change> = await response.json()
        if (signal.aborted) return
        for (const { query, state, name } of targets) {
          const change = changes[name]
          // Ignore navigation, changed filters and a newer local mutation/refetch.
          if (!change || cache.get(query.queryHash) !== query || !query.isActive() || query.state !== state) continue
          if ('error' in change) {
            query.setState({ status: 'error', error: new RequestError(change.error) })
            continue
          }
          const previous = state.data
          const value = client.setQueryData(query.queryKey, change.value)
          revisions.set(query, { count: query.state.dataUpdateCount, revision: change.revision })
          if (previous && (known[name] || different(previous, value))) setNotice('有新动态')
        }
        failures = 0
        setNotice(text => text.startsWith('更新失败') ? '' : text)
      } catch (error) {
        if (signal.aborted) return
        failures++
        setNotice('更新失败，稍后自动重试')
        // No permission to serve a stale projection on a denied/failed check.
        for (const [query, state] of snapshots) {
          if (cache.get(query.queryHash) !== query || !query.isActive() || query.state !== state) continue
          query.setState({ status: 'error', error: error instanceof Error ? error : new Error() })
        }
      } finally {
        if (!signal.aborted) {
          if (resuming) requestAnimationFrame(() => { if (!signal.aborted) reveal() })
          timer = window.setTimeout(poll, interval * 2 ** Math.min(failures, 4))
        }
      }
    }
    function visibility() {
      stop()
      if (document.visibilityState === 'hidden') {
        if (document.activeElement instanceof HTMLElement) focus = document.activeElement
        // Cover portals as well as the shell without destroying editors.
        document.body.style.visibility = 'hidden'
      } else void poll(true)
    }
    if (document.visibilityState === 'hidden') visibility()
    else timer = window.setTimeout(poll, interval)
    document.addEventListener('visibilitychange', visibility)
    return () => {
      stop()
      focus = null
      reveal()
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [client, generation, project])
  return notice
}

// The first batch may follow an immediate GET with another asOf timestamp.
function different(before: unknown, after: unknown) {
  const comparable = (value: unknown) => JSON.stringify(value, (key, item) => key === 'asOf' ? undefined : item)
  return comparable(before) !== comparable(after)
}
