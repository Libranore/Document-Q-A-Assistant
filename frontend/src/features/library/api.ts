import { identity as checkIdentity, projects, type Project, RequestError } from '@/transport/api'

export type Version = {
  number: number
  filename: string
  status: 'RECEIVED' | 'PROCESSING' | 'READY' | 'EMPTY' | 'FAILED'
  archived: boolean
}
export type Manual = {
  id: string
  filename: string
  versions: Version[]
  latestAvailableVersion: Version | null
  manageableVersions: number[]
}
export type Document = { id: string; filename: string; folder: string | null; version: number; sharedPersonal: boolean; knowledge?: boolean }
export type Published = Pick<Version, 'number' | 'filename'>

type LibraryScope = { account: string; joined: Project[] }

export function libraryApi(generation: string, recheck: () => void, scope?: string | LibraryScope) {
  async function request<T>(path: string, options: RequestInit): Promise<T> {
    const library = typeof scope === 'object' ? scope : undefined
    const id = /^projects\/([^/]+)\//.exec(path)?.[1]
    const membership = typeof scope === 'string' ? scope : library?.joined.find(p => p.id === id)?.membershipRevision
    if (library && id && !membership) throw new RequestError(409)
    const response = await fetch('/api/' + path, {
      ...options, redirect: 'error', cache: 'no-store',
      headers: { ...options.headers, 'X-Session-Generation': generation,
        ...(membership && { 'X-Membership-Revision': membership }) },
    })
    if (!response.ok) {
      if ([401, 403, 404, 409].includes(response.status)) recheck()
      throw new RequestError(response.status)
    }
    const result = await response.json()
    if (!library) return result
    // A successful reply can arrive after removal or re-login, before the next poll.
    const timeout = AbortSignal.timeout(4000)
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
    try {
      if (id) {
        const current = await projects(generation, signal)
        if (!current.some(p => p.id === id && p.accepted && p.membershipRevision === membership))
          throw new RequestError(409)
      } else {
        const current = await checkIdentity(signal)
        if (current?.generation !== generation || current.account !== library.account)
          throw new RequestError(409)
      }
    } catch (error) {
      if (!options.signal?.aborted) recheck()
      throw error
    }
    return result
  }

  function read<T>(path: string, signal: AbortSignal) {
    return request<T>(path, { signal })
  }

  function write<T>(path: string, data: unknown, method = 'POST') {
    return request<T>(path, {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    })
  }

  async function upload(file: File, project?: string, id?: string, folder?: string) {
    if (file.size > 5 * 1024 * 1024 || !/\.(md|markdown)$/i.test(file.name))
      throw new RequestError(400)
    const suffix = id ? '/' + id + '/versions' : ''
    if (project) {
      const bytes = await file.arrayBuffer()
      let text: string
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
      catch { throw new RequestError(400) }
      return write<Document>('projects/' + project + '/documents' + suffix, { filename: file.name, text, folder })
    }
    const body = new FormData()
    body.append('file', file)
    return request<Manual>('manuals' + suffix, { method: 'POST', body })
  }

  return { read, write, upload }
}

export type Api = ReturnType<typeof libraryApi>

export function message(error: unknown) {
  if (error instanceof RequestError) {
    switch (error.status) {
      case 400: case 413: return '请检查输入。资料须为 UTF-8 Markdown 文件，大小不超过 5 MB。'
      case 401: case 403: case 404: return '无法访问资料，请重新核对登录与项目权限。'
      case 409: return '版本、目录或会话已变化，请刷新后重新核对。'
    }
  }
  return '暂时无法确认操作结果，请刷新后核对。'
}
