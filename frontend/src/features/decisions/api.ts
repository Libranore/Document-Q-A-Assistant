import { RequestError } from '@/transport/api'

export type Selection = { business: string; asOf: string }
export type Entry = {
  category: 'original' | 'proposal' | 'approved'
  ref: {
    kind: 'SHARED' | 'ISSUE' | 'MERGE_REQUEST'
    repository: string; repositoryId?: number; mr: number; sha: string
    path: string; blob: string; at: string; note?: string
  }
  status: string; text: string; business: string; url: string
  actor: string; observed: string | null; rules: string
}
export type Review = { businesses: string[]; entries: Entry[]; partial: boolean }

export async function review(project: string, generation: string, selection: Selection, signal: AbortSignal): Promise<Review> {
  const response = await fetch('/api/projects/' + encodeURIComponent(project) + '/decision-review?' + new URLSearchParams(selection), {
    headers: { 'X-Session-Generation': generation }, cache: 'no-store', redirect: 'error', signal,
  })
  if (!response.ok) throw new RequestError(response.status)
  return response.json()
}
