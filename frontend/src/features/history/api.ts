import { RequestError } from '@/transport/api'

export type Entry = { id: string; question: string }
export type Selection = { id: string; filename: string; version?: number }
export type Quote = {
  text: string
  citation: { manualId: string; filename: string; version?: number; position: number; start: number; end: number }
}
export type AnswerEvent =
  | { type: 'scope'; scope: Selection[]; conversationId: string }
  | { type: 'supported' | 'conflict'; item: { item: string } & (Quote | { sources: Quote[] }) }
  | { type: 'complete'; missing: string[] }
  | { type: 'error'; message: string }
export type Turn = Entry & { status: string; events: AnswerEvent[] }

type Question = { conversationId?: string; question: string; manualIds: string[]; all: boolean; versions?: Record<string, number> }

export async function ask(generation: string, question: Question, signal: AbortSignal,
  receive: (event: AnswerEvent) => void) {
  const response = await fetch('/api/questions', {
    method: 'POST', signal, cache: 'no-store', redirect: 'error',
    headers: { 'Content-Type': 'application/json', 'X-Session-Generation': generation },
    body: JSON.stringify(question),
  })
  if (!response.ok || !response.body) throw new RequestError(response.status)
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
        if (line.trim()) receive(JSON.parse(line))
      }
    }
    if (buffer.trim() && !signal.aborted) receive(JSON.parse(buffer))
  } finally {
    await reader.cancel().catch(() => {})
  }
}
