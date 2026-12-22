import * as I from './icons'
import { ReactNode } from 'react'
import { Space, Source, source, open, label, d, ui, draw, pop, toggle } from './state'
export function Icon({ i, n = 17 }: { i: keyof typeof I; n?: number }) {
  const Shape = I[i]
  return <Shape size={n} strokeWidth={1.8} aria-hidden />
}
export function Btn({
  i,
  t,
  on,
  k = '',
  children,
  disabled = false,
}: {
  i?: keyof typeof I
  t?: string
  on: () => void
  k?: string
  children?: ReactNode
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      title={t}
      aria-label={t}
      disabled={disabled}
      className={k + (!children ? ' icon' : '')}
      onClick={on}
    >
      {i && <Icon i={i} />}
      {children}
    </button>
  )
}
export function Select({
  v,
  items,
  on,
  title,
}: {
  v: string
  items: string[]
  on: (s: string) => void
  title: string
}) {
  return (
    <select
      title={title}
      aria-label={title}
      value={v}
      onChange={(e) => {
        on(e.target.value)
        draw()
      }}
    >
      {items.map((x) => (
        <option key={x}>{x}</option>
      ))}
    </select>
  )
}
export function Tabs({ v, items, on }: { v: string; items: string[]; on: (s: string) => void }) {
  return (
    <div className="tabs">
      {items.map((x) => (
        <button
          key={x}
          className={v === x ? 'active' : ''}
          onClick={() => {
            on(x)
            draw()
          }}
        >
          {x}
        </button>
      ))}
    </div>
  )
}
export function Badge({ s }: { s: Space }) {
  return (
    <span className={'badge ' + s}>
      <Icon n={15} i={s === 'me' ? 'UserRound' : s === 'a' ? 'Layers' : s === 'b' ? 'Package' : 'Box'} />
    </span>
  )
}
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
export function Stars({ n = 18 }: { n?: number }) {
  return (
    <svg width={n} height={n} viewBox="0 0 24 24" fill="currentColor">
      <path d="M10 3Q11.5 12 20 13Q11.5 14 10 23Q8.5 14 0 13Q8.5 12 10 3M19 0Q19.6 4.4 24 5Q19.6 5.6 19 10Q18.4 5.6 14 5Q18.4 4.4 19 0" />
    </svg>
  )
}
export function Line({
  x,
  check = false,
  info = '',
  click,
}: {
  x: Source
  check?: boolean
  info?: string
  click?: () => void
}) {
  return (
    <div className="line">
      {check && (
        <input
          type="checkbox"
          aria-label={'选择 ' + x.title + ' ' + x.ver}
          checked={ui.sel.includes(x.id)}
          onChange={() => {
            if (ui.sel.length && source(ui.sel[0])?.s !== x.s) return draw('仅能选择同一个空间的资料')
            ui.target = x.s
            toggle(ui.sel, x.id)
          }}
        />
      )}
      <button className="fill" onClick={click || (() => open(x.id))}>
        <span className={'tile ' + (x.repo ? 'orange' : 'blue')}>
          <Icon i={x.repo ? 'GitMerge' : x.kind === '交付' ? 'Box' : 'FileText'} />
        </span>
        <div className="grow">
          {x.title} <span className="tag">{x.ver}</span>
          <small>
            {label(x.s)} · {x.repo || x.kind}
            {info && ' · ' + info}
          </small>
        </div>
        <Icon i="ChevronRight" n={14} />
      </button>
    </div>
  )
}
export function Follow({ id }: { id: string }) {
  return (
    <Btn k="outline" i={d.follows.includes(id) ? 'BellRing' : 'Bell'} on={() => toggle(d.follows, id)}>
      {d.follows.includes(id) ? '已关注' : '关注'}
    </Btn>
  )
}
export function Empty({ text = '当前没有相关内容', children }: { text?: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <Icon i="Inbox" n={28} />
      <p>{text}</p>
      {children}
    </div>
  )
}
export function Head({ title, sub, children }: { title: string; sub?: string; children?: ReactNode }) {
  return (
    <div className="heading row wrap">
      <div className="grow">
        <h1>{title}</h1>
        {sub && <small>{sub}</small>}
      </div>
      {children}
    </div>
  )
}
export function Field({
  hint,
  area = false,
  field = 'text',
}: {
  hint: string
  area?: boolean
  field?: 'text' | 'note' | 'q'
}) {
  const props = {
    placeholder: hint,
    'aria-label': hint,
    value: ui[field],
    autoFocus: field !== 'note',
    onChange: (e: { target: { value: string } }) => {
      ui[field] = e.target.value
      draw()
    },
  }
  return area ? <textarea {...props} /> : <input {...props} />
}
export function Modal({
  title,
  children,
  close = () => pop(),
  wide = false,
  drawer = false,
}: {
  title: string
  children: ReactNode
  close?: () => void
  wide?: boolean
  drawer?: boolean
}) {
  return (
    <div
      className={'shade ' + (drawer ? 'drawer' : '')}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close()
      }}
    >
      <section role="dialog" aria-label={title} className={'modal ' + (wide ? 'wide' : '')}>
        <div className="row modalHead">
          <h2 className="grow">{title}</h2>
          <Btn t="关闭" i="X" on={close} />
        </div>
        {children}
      </section>
    </div>
  )
}
