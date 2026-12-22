export function Mark() {
  return (
    <svg viewBox="0 0 32 32" width="30" height="30">
      <path d="M2 9 16 1l14 8-14 8z" fill="#768bff" />
      <path d="M2 14l14 8 14-8v6l-14 8-14-8z" fill="#3951ef" />
      <path d="M16 17 30 9v6l-14 8z" fill="#2437ce" />
      <path d="M2 9l14 8v6L2 15z" fill="#5366ff" />
    </svg>
  )
}

import { Layers, UserRound } from 'lucide-react'
import type { Project } from '@/transport/api'

export function Badge({ project }: { project?: Project }) {
  return project
    ? <span className="badge" style={{ backgroundColor: ['#5476f5', '#db7724', '#179983'][project.id.charCodeAt(0) % 3] }}><Layers size={15} /></span>
    : <span className="badge bg-tint text-link"><UserRound size={15} /></span>
}
