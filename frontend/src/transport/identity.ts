import { request, RequestError } from './api'

type Authorization = {
  gitlab: { username: string } | null
  oauthConfigured: boolean
  method: 'TOKEN' | 'OAUTH' | null
  expired: boolean
}

export async function gitLabIdentity(generation: string, signal: AbortSignal) {
  const response = await request('/api/gitlab', { signal, headers: { 'X-Session-Generation': generation } })
  const revision = response.headers.get('X-GitLab-Revision')
  if (!revision) throw new RequestError(409)
  const binding: Authorization = await response.json()
  return { ...binding, revision }
}

export type GrantAction = { action: 'authorize'; returnTo: string } | { action: 'token'; token: string } | { action: 'unbind' }

export async function changeGitLab(generation: string, revision: string, grant: GrantAction) {
  const headers = { 'X-Session-Generation': generation, 'X-GitLab-Revision': revision }
  if (grant.action === 'unbind') {
    await request('/api/gitlab', { method: 'DELETE', headers })
    return
  }
  const query = grant.action === 'authorize' ? '?returnTo=' + encodeURIComponent(grant.returnTo) : ''
  const response = await request('/api/gitlab/' + grant.action + query, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(grant.action === 'token' ? { token: grant.token } : {}),
  })
  if (grant.action === 'authorize') return (await response.json() as { url: string }).url
}
