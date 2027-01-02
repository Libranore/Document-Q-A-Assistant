import { createContext, useContext, useReducer, useEffect, useState, type ReactNode } from 'react'
import { usePreferences } from './preferences'
import { useNavigate } from 'react-router'
import type { Identity, Project } from '@/transport/api'

type View = { recent: string[]; collapsed: boolean; mobile: boolean }
type Action =
  | { type: 'visit'; id: string; allowed: string[] }
  | { type: 'desktop' }
  | { type: 'mobile'; open: boolean }

function reducer(state: View, action: Action): View {
  switch (action.type) {
    case 'desktop': return { ...state, collapsed: !state.collapsed }
    case 'mobile': return { ...state, mobile: action.open }
    case 'visit': {
      const recent = state.recent.filter(id => action.allowed.includes(id) && id !== action.id)
      if (action.id) recent.unshift(action.id)
      return { ...state, recent: recent.slice(0, 5), mobile: false }
    }
  }
}

function useMedia(query: string) {
  const [media] = useState(() => matchMedia(query))
  const [enabled, setEnabled] = useState(media.matches)
  useEffect(() => {
    const update = () => setEnabled(media.matches)
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [media])
  return enabled
}

export type Preferences = { current?: { generation: string; theme: string; collapsed: boolean } }
type SessionView = { generation: string; preferences: Preferences; notifyTabs?: () => void }

function useView({ generation, preferences, notifyTabs }: SessionView) {
  const previous = preferences.current?.generation === generation ? preferences.current : undefined
  const narrow = useMedia('(max-width: 899px)')
  const dark = useMedia('(prefers-color-scheme: dark)')
  const { settings, save } = usePreferences(generation)
  const [localTheme, preview] = useState<string>()
  const theme = localTheme ?? settings.data?.theme ?? previous?.theme ?? '跟随系统'
  function setTheme(value: string) {
    preview(value)
    save.mutate({ kind: 'theme', value }, { onSuccess: () => preview(undefined) })
  }
  function cycleTheme() {
    setTheme(theme === '浅色' ? '深色' : theme === '深色' ? '跟随系统' : '浅色')
  }
  useEffect(() => {
    const root = document.documentElement
    root.dataset.theme = theme
    root.classList.toggle('dark', theme === '深色' || (theme === '跟随系统' && dark))
    return () => {
      delete root.dataset.theme
      root.classList.remove('dark')
    }
  }, [theme, dark])
  const [view, dispatch] = useReducer(reducer, { recent: [], collapsed: previous?.collapsed ?? false, mobile: false })
  useEffect(() => {
    preferences.current = { generation, theme, collapsed: view.collapsed }
  }, [preferences, generation, theme, view.collapsed])
  const navigate = useNavigate()
  function go(id?: string) {
    dispatch({ type: 'mobile', open: false })
    void navigate(id ? '/p/' + encodeURIComponent(id) : '/')
  }
  return { view, dispatch, go, narrow, theme, setTheme, cycleTheme, notifyTabs, settings, save }
}

const Context = createContext<ReturnType<typeof useView> | null>(null)
export function ViewProvider({ children, ...session }: SessionView & { children: ReactNode }) {
  return <Context.Provider value={useView(session)}>{children}</Context.Provider>
}
export function useWorkspace() {
  const state = useContext(Context)
  if (!state) throw new Error('缺少工作空间')
  return state
}

export type Space = { identity: Identity; current?: Project; joined: Project[]; invitations: Project[] }
