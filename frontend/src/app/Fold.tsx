import { ChevronDown, ChevronRight } from 'lucide-react'
import { Button } from '@/ui/button'
import { useWorkspace } from './session'

const labels = { projects: '已加入项目', invitations: '待接受邀请', continue: '继续工作', todos: '我的待办' }

export function useFold(section: keyof typeof labels) {
  const { settings, save } = useWorkspace()
  const folded = settings.data?.folded?.includes(section) ?? false
  const Icon = folded ? ChevronRight : ChevronDown
  const label = (folded ? '展开' : '折叠') + labels[section]
  const toggle = <Button size="icon" variant="ghost" aria-expanded={!folded} aria-label={label}
    title={label} onClick={() => save.mutate({ kind: 'fold', value: section, enabled: !folded })}>
    <Icon size={16} />
  </Button>
  return { folded, toggle }
}
