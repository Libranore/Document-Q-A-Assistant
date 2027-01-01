import { createContext, useContext, useLayoutEffect, useRef } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router'
import { BookOpen, ListChecks, MessagesSquare } from 'lucide-react'
import type { Space } from './session'
import { libraryApi } from '@/features/library/api'

type Locator = {
  project?: string | null; kind: 'document' | 'conversation' | 'task'; id: string
  version?: number; filtered?: boolean
}
export type Visit = Locator & {
  key: string; title: string; version: number; latest: number; offset: number; visited: string
}
export const ResumeContext = createContext<Visit | undefined>(undefined)
export const useResume = () => useContext(ResumeContext)

const path = 'workbench/recent'
export function useRecent<T>(generation: string, key = '') {
  return useQuery({
    queryKey: [generation, 'recent', key],
    gcTime: 0, refetchInterval: 5000, retry: false,
    queryFn: ({ signal }) => libraryApi(generation, () => {}).read<T>(path + (key ? '/' + encodeURIComponent(key) : ''), signal),
  })
}

const icons = { document: BookOpen, conversation: MessagesSquare, task: ListChecks }
export function RecentList({ identity, joined, visit }: Pick<Space, 'identity' | 'joined'> & { visit?: (path: string) => void }) {
  const navigate = useNavigate()
  const result = useRecent<Visit[]>(identity.generation)
  if (result.isError) return <p className="py-2 text-sm text-muted">暂时无法核对最近访问。</p>
  if (!Array.isArray(result.data) || !result.data.length) return null
  return <ul className="my-2 grid min-w-0 text-sm" aria-label="最近访问">
    {result.data.slice(0, visit ? 12 : 4).map(item => {
      const project = joined.find(p => p.id === item.project)
      if (item.project && !project) return null
      const Icon = icons[item.kind]
      if (!Icon || !item.key) return null
      const view = item.kind === 'document' ? 'view=library&' : item.kind === 'conversation' ? 'view=history&' : ''
      const target = (project ? '/p/' + project.id : '/') + '?' + view + 'resume=' + item.key
      return <li key={item.key} className="min-w-0">
        <button className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left hover:bg-tint focus-visible:bg-tint"
          onClick={() => visit ? visit(target) : void navigate(target)}>
          <Icon size={17} className="shrink-0 text-muted" />
          <span className="min-w-0 grow">
            <span className="block truncate font-medium">{item.title}{item.version ? ' · V' + item.version : ''}</span>
            <span className="block truncate text-xs text-muted">{project?.name ?? '个人空间'}
              {item.latest !== item.version && ' · 版本已变，请复核'}</span>
          </span>
          <time className="shrink-0 text-xs text-muted" dateTime={item.visited}>
            {new Date(item.visited).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
          </time>
        </button>
      </li>
    })}
  </ul>
}

// Mounted only after the original has been authorized and loaded. Never serialize a page, form or URL.
export function Remember({ generation, project, kind, id, version = 0, filtered = false }: Locator & { generation: string }) {
  const marker = useRef<HTMLSpanElement>(null)
  const client = useQueryClient()
  const resume = useResume()
  const initial = useRef(resume)
  useLayoutEffect(() => {
    const area = marker.current?.closest<HTMLElement>('.overflow-auto, .overflow-y-auto, main')
    if (!area) return
    const target = initial.current
    if (target?.id === id && target.kind === kind && target.version === version) {
      area.scrollTop = target.offset
      initial.current = undefined
    }
    let offset = Math.max(0, Math.round(area.scrollTop))
    let timer: number | undefined
    const api = libraryApi(generation, () => {})
    function save() {
      timer = undefined
      void api.write(path, { project, kind, id, version, filtered, offset })
        .then(() => client.invalidateQueries({ queryKey: [generation, 'recent', ''] }))
        .catch(() => {}) // Failure to remember must not prevent reading.
    }
    function changed() {
      window.clearTimeout(timer)
      offset = Math.max(0, Math.round(area!.scrollTop))
      timer = window.setTimeout(save, 450)
    }
    timer = window.setTimeout(save, 0)
    area.addEventListener('scroll', changed)
    return () => {
      area.removeEventListener('scroll', changed)
      window.clearTimeout(timer)
      if (timer !== undefined) save()
    }
  }, [generation, project, kind, id, version, filtered, client])
  return <span hidden ref={marker} />
}
