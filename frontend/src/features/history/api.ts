import type { Detail } from './Detail'
import { RequestError } from '@/transport/api'

export type Entry = { id: string; question: string }
export type Selection = { id: string; filename: string; version?: number }
export type Quote = {
  text: string
  citation: { manualId: string; filename: string; version?: number; position: number; start: number; end: number }
}
export type AnswerEvent = { turnId?: string; sequence?: number } & (
  | { type: 'scope'; detail?: Detail; scope: Selection[]; conversationId: string }
  | { type: 'supported' | 'conflict'; item: { item: string } & (Quote | { sources: Quote[] }) }
  | { type: 'complete'; missing: string[] }
  | { type: 'error'; message: string }
)
export type Turn = Entry & { status: string; events: AnswerEvent[] }

type Question = {
  conversationId?: string; detail?: string; question: string; manualIds: string[]; all: boolean
  retryOf?: string; afterTurn?: string; versions: Record<string, number>
}

// Legacy events have no sequence. Keep their persisted order and never deduplicate by quote text.
export function ordered(turn: Turn) {
  const result = new Map<number, AnswerEvent>()
  turn.events.forEach((event, index) => {
    if (event.turnId && event.turnId !== turn.id) return
    const sequence = event.sequence ?? index
    if (!result.has(sequence)) result.set(sequence, event)
  })
  return [...result.entries()].sort(([a], [b]) => a - b).map(([, event]) => event)
}

export async function stopAnswer(generation: string, conversation: string, turn: string, signal: AbortSignal) {
  const response = await fetch('/api/conversations/' + encodeURIComponent(conversation) +
    '/turns/' + encodeURIComponent(turn) + '/stop', {
    method: 'POST', signal, redirect: 'error', cache: 'no-store', headers: { 'X-Session-Generation': generation },
  })
  if (!response.ok) throw new RequestError(response.status)
}

export async function ask(generation: string, question: Question, signal: AbortSignal,
  receive: (event: AnswerEvent) => void) {
  const response = await fetch('/api/questions', {
    method: 'POST', signal, cache: 'no-store', redirect: 'error',
    headers: { 'Content-Type': 'application/json', 'X-Session-Generation': generation },
    body: JSON.stringify(question),
  })
  if (!response.ok || !response.body) throw new RequestError(response.status)
  let turnId: string | undefined
  let next = 0
  const pending = new Map<number, AnswerEvent>()
  function accept(line: string) {
    const event: AnswerEvent = JSON.parse(line)
    if (event.sequence === undefined) return receive(event)
    if (!Number.isSafeInteger(event.sequence) || event.sequence < 0 || !event.turnId) throw new Error('事件序号无效')
    turnId ??= event.turnId
    if (event.turnId !== turnId || event.sequence < next || pending.has(event.sequence)) return
    pending.set(event.sequence, event)
    while (pending.has(next)) {
      receive(pending.get(next)!)
      pending.delete(next++)
    }
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += value
      let newline
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        if (line.trim()) accept(line)
      }
    }
    if (buffer.trim() && !signal.aborted) accept(buffer)
  } finally {
    await reader.cancel().catch(() => {})
  }
}
