import { useResume } from '@/app/Recent'
import { useSearchParams } from 'react-router'
import type { Space } from '@/app/session'
import { PersonalHistory } from './Personal'
import { ProjectHistory } from './Project'

export function useHistoryView() {
  return useSearchParams()[0].get('view') === 'history'
}

export function History({ identity, current }: Space) {
  const resume = useResume()
  const [params] = useSearchParams()
  const turn = resume?.id ?? params.get('turn') ?? ''
  const initial = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(turn) ? turn : undefined
  return (
    <main>
      <div className="content">
        <h1>{current ? '项目问答' : '个人问答'}</h1>
        <p className="mt-2 mb-6 text-muted">
          {current ? current.name + ' · 历史内容按当前权限核实' : '仅自己可见 · 旧引用保留作答时的手册版本'}
        </p>
        {current ? <ProjectHistory initial={initial} identity={identity} project={current} /> : <PersonalHistory initial={initial} identity={identity} />}
      </div>
    </main>
  )
}
