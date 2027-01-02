import type { Batch } from '@/app/BatchProgress'
import { RequestError } from '@/transport/api'

export type Repository = { id: string; path: string }
export type Coverage = {
  instance: string
  revision: string
  authorized: boolean
  paused: boolean
  legacy: boolean
  partial: boolean
  repositories: (Repository & { connected: boolean; failed: boolean; lastSuccess: string | null })[]
  choices: Repository[]
  batches?: Batch[]
}
export type Action = 'associate' | 'detach' | 'sync' | 'background'

export function repositoryApi(projectId: string, generation: string) {
  const base = '/api/projects/' + encodeURIComponent(projectId) + '/repository-coverage'
  async function call(path: string, signal: AbortSignal, body?: object) {
    const response = await fetch(base + path, {
      method: body ? 'POST' : 'GET', cache: 'no-store', redirect: 'error', signal,
      headers: { 'X-Session-Generation': generation, ...(body && { 'Content-Type': 'application/json' }) },
      body: body && JSON.stringify(body),
    })
    if (!response.ok) throw new RequestError(response.status)
    return response
  }
  return {
    async read(choosing: boolean, signal: AbortSignal): Promise<Coverage> {
      return (await call(choosing ? '/choices' : '', signal)).json()
    },
    async change(action: Action, { instance, revision }: Coverage, repositoryIds: string[], signal: AbortSignal) {
      const response = await call('/' + action, signal, { instance, revision, repositoryIds })
      if (action === 'background') return (await response.json()).jobId as string
    },
  }
}
