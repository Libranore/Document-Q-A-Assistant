import '@testing-library/jest-dom/vitest'
import { cleanup, render } from '@testing-library/react'
import { afterEach, expect, test } from 'vitest'
import { Answer, type Citation } from './Answer'

afterEach(cleanup)

test('明确替代时先读到新决定，同时保留旧版条件与实施缺口', () => {
  const decision = (n: number, relation: 'previous' | 'replaces'): Citation => {
    const sha = String(n).repeat(40)
    const at = '2026-03-0' + n + 'T00:00:00Z'
    return { href: '/' + n, path: '重试.md', sha, label: '原文及批准记录', quote: '允许重试 ' + n + ' 次。',
      version: { at, mr: n, branch: 'main', decision: { approvedAt: at, approvedSha: sha, relation } } }
  }
  const { container } = render(<Answer text="允许重试 3 次。旧版需发布后生效。修订后允许重试 4 次。"
    citations={[decision(3, 'previous'), decision(4, 'replaces')]} />)
  expect(container.textContent?.match(/允许重试 [34] 次/)?.[0]).toBe('允许重试 4 次')
  expect(container).toHaveTextContent('旧版需发布后生效')
  expect(container).toHaveTextContent('实现未知')
})
