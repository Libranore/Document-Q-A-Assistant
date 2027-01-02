import { Remember, useResume } from '@/app/Recent'
import { useMemo } from 'react'
import { useNavigate } from 'react-router'
import type { PageObject } from '@/features/history/ContextPanel'
import { AssistantFrame } from '@/features/history/Assistant'
import { useQuery } from '@tanstack/react-query'
import { Button } from '@/ui/button'
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/ui/dialog'
import { message, type Api, type Version, type Manual } from './api'

export type Scope = { api: Api; generation: string; project?: string; revision?: string }

function Source({ api, generation, project, revision, path, version, latest, manualId, document, filtered }: Scope & {
  manualId?: string; document?: string; filtered?: boolean
  latest?: number; path: string; version: Pick<Version, 'number' | 'filename'>
}) {
  const manual = manualId
  const current = useQuery({
    queryKey: [generation, 'me', 'reading-version', manual], enabled: !!manual,
    queryFn: ({ signal }) => api.read<Manual>('manuals/' + manual, signal),
    refetchOnWindowFocus: 'always', refetchInterval: q => q.state.error ? 15000 : 3000,
  })
  const newest = current.data?.latestAvailableVersion?.number ?? latest
  const source = useQuery({
    refetchInterval: project ? 3000 : false,
    queryKey: [generation, project ?? 'me', 'source', path, revision],
    queryFn: ({ signal }) => api.read<{ text: string }>(path, signal),
  })
  return (
    <>
      <DialogTitle className="pr-10">{source.isError ? '资料不可读' : version.filename + ' · V' + version.number}</DialogTitle>
      <p className="my-3 text-sm text-muted">{project ? '项目共享' : '仅自己可见'} · 原文</p>
      {newest && newest > version.number && <p role="status" className="mb-3 text-sm text-link">已有新版 V{newest}，当前仍在阅读 V{version.number}。可返回版本记录查看。</p>}
      {source.isPending ? <p role="status">正在读取…</p>
        : source.isError ? <p role="alert">{message(source.error)}</p>
        : <>
          {(manualId || document) && <Remember generation={generation} project={project} kind="document"
            id={manualId ?? document!} version={version.number} filtered={filtered} />}
          <pre className="border-t pt-5 font-sans leading-7 whitespace-pre-wrap">{source.data.text}</pre>
        </>}
    </>
  )
}

export function Reader(props: Parameters<typeof Source>[0] & { manual?: string }) {
  const navigate = useNavigate()
  const resume = useResume()
  const { manual, document, version: { number: version, filename } } = props
  const page = useMemo<PageObject>(() => {
    const label = filename + ' · V' + version
    if (document) return { kind: 'document', document, version, label }
    if (manual) return { kind: 'manual', id: manual, version, label }
    return { kind: 'readonly', label: label + '（仅供阅读）' }
  }, [manual, document, version, filename])
  const restored = resume?.kind === 'document' && resume.id === (document ?? props.manualId) && resume.version === version
  return (
    <Dialog defaultOpen={restored} onOpenChange={open => {
      if (!open && restored) void navigate('?view=library', {
        replace: true, state: { folderOf: props.filtered ? document : undefined },
      })
    }}>
      <DialogTrigger asChild>
        <Button size="sm" variant="link">查看 V{props.version.number} 原文</Button>
      </DialogTrigger>
      <DialogContent className="inset-0 h-dvh max-h-dvh w-full">
        <AssistantFrame detail page={page}>
          <div className="mx-auto max-w-3xl p-6"><Source {...props} /></div>
        </AssistantFrame>
      </DialogContent>
    </Dialog>
  )
}
