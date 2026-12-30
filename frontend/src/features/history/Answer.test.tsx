import '@testing-library/jest-dom/vitest'
import { cleanup, render } from '@testing-library/react'
import { afterEach, expect, test } from 'vitest'
import { Answer, AnswerReport, type Citation } from './Answer'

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

test('三种详略都展示反例和未知结论，详细版直接展开核实依据', () => {
  const reports = [{ revision: 3, at: '2026-12-29', environment: '正式环境',
    versions: [{ repository: 'team/pay', mr: 64, sha: 'a'.repeat(40), deploymentTimes: [] }],
    checks: [{ scenario: '退款重试', approval: '已批准', implementation: '待核对', test: '结果矛盾', todo: '先复测失败条件' }] }]
  const sources = [{ digest: 'id', url: 'https://example.test/ref', quote: '核实验收原文' }]
  for (const detail of ['concise', 'standard', 'detailed'] as const) {
    const view = render(<AnswerReport reports={reports} sources={sources} detail={detail} />)
    expect(view.container).toHaveTextContent('实际部署未知')
    expect(view.container).toHaveTextContent('冲突 · 测试结果矛盾')
    expect(view.container).toHaveTextContent('先复测失败条件')
    expect(view.getByText('核实验收原文')).toHaveAttribute('href', sources[0].url)
    expect(view.container.querySelector('details')?.open).toBe(detail === 'detailed')
    view.unmount()
  }
})
