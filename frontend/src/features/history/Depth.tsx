import { Button } from '@/ui/button'
import { Dialog, DialogContent, DialogTitle } from '@/ui/dialog'

export function Depth({ initial }: { initial?: string }) {
  return <label className="block">调查深度
    <select name="depth" defaultValue={initial || 'auto'}
      className="ml-2 rounded-lg border border-input bg-background p-2">
      <option value="auto">自动</option>
      <option value="quick">快速</option>
      <option value="deep">深度</option>
    </select>
  </label>
}

export type Estimate = {
  question: string
  range: string
  budget?: string
  later?: () => void
  cancel?: () => void
  resume?: boolean
  submit: (depth: 'quick' | 'deep') => void
}

export function ConfirmDepth({ estimate, close }: { estimate: Estimate; close: (narrow?: boolean) => void }) {
  return <Dialog open onOpenChange={open => { if (!open) close() }}>
    <DialogContent className="left-1/2 top-1/2 w-[min(92vw,30rem)] -translate-x-1/2 -translate-y-1/2 space-y-4 rounded-xl p-6 [overflow-wrap:anywhere]">
      <DialogTitle className="pr-8 font-semibold">确认深度调查</DialogTitle>
      <p>{estimate.question}</p>
      <p className="rounded-lg bg-tint p-3 text-sm">{estimate.range}</p>
      {estimate.budget && <p className="text-sm font-medium">{estimate.budget}</p>}
      <p className="text-sm">限定单仓库后，预计并行读取票据和 MR 两项，再按最新提交核对测试。默认核对生产环境，可在问题中指定沙箱。其他问题在所选范围内核对原文和冲突。实际耗时、资料量与费用未知。</p>
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" onClick={() => close()}>取消</Button>
        {estimate.later && <Button variant="ghost" onClick={estimate.later}>稍后确认</Button>}
        {!estimate.resume && <Button variant="outline" onClick={() => close(true)}>缩小范围</Button>}
        {!estimate.resume && <Button variant="outline" onClick={() => estimate.submit('quick')}>改用快速</Button>}
        <Button onClick={() => estimate.submit('deep')}>确认调查</Button>
      </div>
    </DialogContent>
  </Dialog>
}
