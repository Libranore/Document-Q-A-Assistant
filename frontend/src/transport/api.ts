export type Identity = { account: string; generation: string }

export class RequestError extends Error {
  constructor(readonly status: number) {
    super('HTTP ' + status)
  }
}

export const legacy = (path: string) => import.meta.env.LEGACY_ORIGIN + path

const sessionPath = '/api/account-session'

export async function request(path: string, options: RequestInit) {
  const response = await fetch(path, { cache: 'no-store', redirect: 'error', ...options })
  if (!response.ok) throw new RequestError(response.status)
  return response
}

export async function identity(signal: AbortSignal): Promise<Identity | null> {
  try {
    const response = await request(sessionPath, { signal })
    return await response.json()
  } catch (error) {
    if (error instanceof RequestError && error.status === 401) return null
    throw error
  }
}

export async function login(form: FormData) {
  await request(sessionPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ account: form.get('account'), password: form.get('password') }),
  })
}

export type Project = { id: string; name: string; creator: string; accepted: boolean; membershipRevision: string }

export async function projects(generation: string, signal: AbortSignal): Promise<Project[]> {
  const response = await request('/api/projects', { signal, headers: { 'X-Session-Generation': generation } })
  return response.json()
}

export async function logout(generation: string) {
  await request(sessionPath, { method: 'DELETE', headers: { 'X-Session-Generation': generation } })
}
