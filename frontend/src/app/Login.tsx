import { useState, type FormEvent } from 'react'
import { ArrowRight } from 'lucide-react'
import { login, legacy, RequestError } from '@/transport/api'
import { Button } from '@/ui/button'
import { Mark } from '@/ui/Brand'
import { Landscape } from '@/ui/Landscape'

export function Login({ onSuccess }: { onSuccess: () => void }) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending) return
    setPending(true)
    setError('')
    try {
      await login(new FormData(event.currentTarget))
      if (new URLSearchParams(location.search).has('resume')) history.replaceState(null, '', '/workbench/')
      onSuccess()
    } catch (error) {
      setPending(false)
      setError(error instanceof RequestError && error.status === 401
        ? '账号或密码有误，请核对后重试。' : '登录失败，请稍后重试。')
    }
  }

  return (
    <main className="grid min-h-dvh place-items-center bg-sidebar p-5">
      <div className="w-full max-w-[420px] overflow-hidden rounded-2xl border bg-background shadow-sm">
        <div className="landscape flex h-36 flex-col justify-center gap-3 px-8">
          <Landscape />
          <Mark />
          <h1>登录研据</h1>
        </div>
        <form method="post" onSubmit={submit} className="grid gap-5 p-6 sm:p-8">
          <label>账号
            <input name="account" autoComplete="username" required maxLength={64} placeholder="助手账号" />
          </label>
          <label>密码
            <input type="password" name="password" autoComplete="current-password" required maxLength={256} />
          </label>
          {error && <p role="alert" className="text-destructive">{error}</p>}
          <Button type="submit" disabled={pending} className="h-10">
            {pending ? '正在登录…' : '登录'} <ArrowRight size={16} />
          </Button>
          <Button variant="link" size="sm" asChild><a href={legacy('/projects.html')}>注册助手账号</a></Button>
          <a className="text-center text-sm underline" href={legacy('/delivery.html')}>项目决定查证</a>
        </form>
      </div>
    </main>
  )
}
