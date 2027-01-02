import { RequestError } from '@/transport/api'

export type Source = { id: number; path: string }
export type Merge = { repositoryId: number; repository: string; mr: number }
export type Task = { id: string; owner: string; status: 'DRAFT' | 'IN_PROGRESS' | 'COMPLETED' | 'CANCELLED' }
export type Scope = Task & {
  draftVersion: number | null
  issueRepositoryId: number | null
  target: null | { issue: number; repository: string; environment: string; configuration: string }
  mergeRequests: Merge[]
  repair?: boolean
  sha?: string | null
}
export type Selection = {
  issueRepositoryId: number
  issue: number
  environment: string
  configuration: string
  mergeRequests: Pick<Merge, 'repositoryId' | 'mr'>[]
  sha?: string
}
export type Command = { action: 'save'; selection: Selection } | { action: 'start' | 'copy' }

export function draftApi(project: string, generation: string, revisions?: { membership: string; sources: string }) {
  async function request<T>(path: string, signal: AbortSignal, method = 'GET', body?: unknown): Promise<T> {
    const response = await fetch('/api/projects/' + encodeURIComponent(project) + '/tasks' + path, {
      method, signal, cache: 'no-store', redirect: 'error',
      headers: { 'X-Session-Generation': generation,
        ...(revisions && { 'X-Membership-Revision': revisions.membership, 'X-Draft-Sources-Revision': revisions.sources }),
        ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: JSON.stringify(body),
    })
    if (!response.ok) throw new RequestError(response.status)
    return response.json()
  }
  return {
    list: (signal: AbortSignal) => request<Task[]>('', signal),
    sources: (signal: AbortSignal) => request<{ sources: Source[]; partial: boolean; revision: string }>('/sources', signal),
    scope: (id: string, signal: AbortSignal) => request<Scope>('/' + encodeURIComponent(id) + '/scope', signal),
    submit(command: Command, task: Scope | undefined, signal: AbortSignal) {
      const path = '/' + encodeURIComponent(task?.id ?? '')
      const version = task?.draftVersion
      if (command.action === 'save') return task
        ? request<Scope>(path + '/draft', signal, 'PUT', { ...command.selection, version })
        : request<Scope>('/drafts', signal, 'POST', command.selection)
      return request<Scope>(path + '/' + command.action, signal, 'POST',
        command.action === 'start' ? { version } : undefined)
    },
  }
}
