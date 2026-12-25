import { RequestError } from '@/transport/api'

export type Citation = { url: string; quote: string; digest: string }
type Version = { repositoryId: number; mr: number; sha: string }
type Check = Version & {
  repository: string; review: string; implementation: string; test: string
  evidence: Citation[]; discussions: Citation[]; suggestions: Citation[]; deployment?: Citation[]
}
export type Requirement = {
  scenario: string; approval: string; implementation: string; test: string; todo: string
  evidence: Citation[]; merges: Check[]; integrationTest?: string; integration?: Citation[]
}
export type Snapshot = {
  revision: number; environment: string; configuration: string; at: string; sha: string; versions?: Version[]
  items: Requirement[]; release: Citation[]; deployment: Citation[]; verified: boolean
}
export type ReportView = {
  id: string; owner: string; status: 'IN_PROGRESS' | 'COMPLETED' | 'CANCELLED'
  canComplete: boolean; canRead: boolean; responsibilityVersion: number; read: boolean; versionStatus: string
  history: { action: string; actor: string; at: string; reason?: string; assignee: string }[]
  target: { repository: string; issue: number; mr: number } | null
  snapshots: Snapshot[]
}
export type Scope = { projectId: string; taskId: string; generation: string }

const base = ({ projectId, taskId }: Scope) => '/api/workbench/projects/' + encodeURIComponent(projectId) + '/tasks/' + encodeURIComponent(taskId)

export async function checkAccess(scope: Scope, signal: AbortSignal) {
  const response = await fetch(base(scope) + '/report/access', {
    signal, cache: 'no-store', redirect: 'error', headers: { 'X-Session-Generation': scope.generation },
  })
  if (!response.ok) throw new RequestError(response.status)
  return (await response.json()).access
}

export function reportApi(scope: Scope) {
  const { generation, taskId } = scope
  const root = base(scope)
  const headers = { 'X-Session-Generation': generation, 'Content-Type': 'application/json' }
  return async ({ signal, read, complete }: { signal: AbortSignal; read?: ReportView; complete?: boolean }) => {
    const current = read?.snapshots.at(-1)
    if (read && (!current || !(complete ? read.canComplete : read.canRead))) throw new Error('当前报告不可确认')
    const body = current && JSON.stringify({
      responsibilityVersion: read?.responsibilityVersion, revision: current.revision,
      ...(current.versions?.length ? { versions: current.versions } : { sha: current.sha }),
    })
    const response = await fetch(root + (complete ? '/complete' : read ? '/read' : '/report'), {
      method: 'POST', headers, signal, body, cache: 'no-store', redirect: 'error',
    })
    if (!response.ok) throw new RequestError(response.status)
    const report: ReportView = await response.json()
    if (report.id !== taskId) throw new Error('报告与任务不符')
    return { report, access: response.headers.get('X-Report-Access') }
  }
}
