import { AssistantFrame } from '@/features/history/Assistant'
import { useQuery } from '@tanstack/react-query'
import { Button } from '@/ui/button'
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/ui/dialog'
import { message, type Api, type Version } from './api'

export type Scope = { api: Api; generation: string; project?: string }

function Source({ api, generation, project, path, version }: Scope & {
  path: string; version: Pick<Version, 'number' | 'filename'>
}) {
  const source = useQuery({
    queryKey: [generation, project ?? 'me', 'source', path],
    queryFn: ({ signal }) => api.read<{ text: string }>(path, signal),
  })
  return (
    <>
      <DialogTitle className="pr-10">{version.filename} · V{version.number}</DialogTitle>
      <p className="my-3 text-sm text-muted">{project ? '项目共享' : '仅自己可见'} · 原文</p>
      {source.isPending ? <p role="status">正在读取…</p>
        : source.isError ? <p role="alert">{message(source.error)}</p>
        : <pre className="border-t pt-5 font-sans leading-7 whitespace-pre-wrap">{source.data.text}</pre>}
    </>
  )
}

export function Reader(props: Parameters<typeof Source>[0] & { manual?: string }) {
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button size="sm" variant="link">查看 V{props.version.number} 原文</Button>
      </DialogTrigger>
      <DialogContent className="inset-0 h-dvh max-h-dvh w-full">
        <AssistantFrame detail manual={props.manual ? { id: props.manual, version: props.version.number } : undefined}>
          <div className="mx-auto max-w-3xl p-6"><Source {...props} /></div>
        </AssistantFrame>
      </DialogContent>
    </Dialog>
  )
}
