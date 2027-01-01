import { useMemo } from 'react'
import type { PageObject } from '@/features/history/ContextPanel'
import { AssistantFrame } from '@/features/history/Assistant'
import { useQuery } from '@tanstack/react-query'
import { Button } from '@/ui/button'
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/ui/dialog'
import { message, type Api, type Version, type Manual } from './api'

export type Scope = { api: Api; generation: string; project?: string }

function Source({ api, generation, project, path, version, latest }: Scope & {
  latest?: number; path: string; version: Pick<Version, 'number' | 'filename'>
}) {
  const manual = !project && path.match(/^manuals\/([^/]+)\//)?.[1]
  const current = useQuery({
    queryKey: [generation, 'me', 'reading-version', manual], enabled: !!manual,
    queryFn: ({ signal }) => api.read<Manual>('manuals/' + manual, signal),
    refetchOnWindowFocus: 'always', refetchInterval: q => q.state.error ? 15000 : 3000,
  })
  const newest = current.data?.latestAvailableVersion?.number ?? latest
  const source = useQuery({
    refetchInterval: project ? 3000 : false,
    queryKey: [generation, project ?? 'me', 'source', path],
    queryFn: ({ signal }) => api.read<{ text: string }>(path, signal),
  })
  return (
    <>
      <DialogTitle className="pr-10">{source.isError ? '资料不可读' : version.filename + ' · V' + version.number}</DialogTitle>
      <p className="my-3 text-sm text-muted">{project ? '项目共享' : '仅自己可见'} · 原文</p>
      {newest && newest > version.number && <p role="status" className="mb-3 text-sm text-link">已有新版 V{newest}，当前仍在阅读 V{version.number}。可返回版本记录查看。</p>}
      {source.isPending ? <p role="status">正在读取…</p>
        : source.isError ? <p role="alert">{message(source.error)}</p>
        : <pre className="border-t pt-5 font-sans leading-7 whitespace-pre-wrap">{source.data.text}</pre>}
    </>
  )
}

export function Reader(props: Parameters<typeof Source>[0] & { manual?: string; document?: string }) {
  const { manual, document, version: { number: version, filename } } = props
  const page = useMemo<PageObject>(() => {
    const label = filename + ' · V' + version
    if (document) return { kind: 'document', document, version, label }
    if (manual) return { kind: 'manual', id: manual, version, label }
    return { kind: 'readonly', label: label + '（仅供阅读）' }
  }, [manual, document, version, filename])
  return (
    <Dialog>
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
