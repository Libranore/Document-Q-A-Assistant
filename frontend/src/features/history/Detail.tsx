import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { RequestError, request, type Identity } from '@/transport/api'
import { Button } from '@/ui/button'

const endpoint = '/api/workbench/answer-detail'
const labels = { concise: '简洁', standard: '标准', detailed: '详细' }
export type Detail = keyof typeof labels
export function detailLabel(detail?: Detail) { return labels[detail ?? 'standard'] + '回答' }

const style = 'ml-2 rounded-lg border border-input bg-background p-2 text-sm'
const options = Object.entries(labels).map(([key, label]) => <option key={key} value={key}>{label}</option>)
const preferenceKey = (identity: Identity) => ['answer-detail', identity.account, identity.generation]

function usePreference(identity: Identity) {
  return useQuery<{ detail: Detail }>({
    queryKey: preferenceKey(identity), retry: false, gcTime: 0,
    queryFn: async ({ signal }) => (await request(endpoint, {
      signal, headers: { 'X-Session-Generation': identity.generation },
    })).json(),
  })
}

function unavailable(error: Error | null) {
  return error instanceof RequestError && [404, 405, 501].includes(error.status)
}

export function DefaultDetail({ identity }: { identity: Identity }) {
  const client = useQueryClient()
  const preference = usePreference(identity)
  const key = preferenceKey(identity)
  const update = useMutation({
    mutationFn: async (detail: string) => (await request(endpoint, {
      method: 'POST', body: JSON.stringify({ detail }),
      headers: { 'Content-Type': 'application/json', 'X-Session-Generation': identity.generation },
    })).json() as Promise<{ detail: Detail }>,
    onSuccess: async value => {
      await client.cancelQueries({ queryKey: key })
      client.setQueryData(key, value)
    },
  })
  if (unavailable(preference.error)) return null
  if (preference.isError) return <p>无法读取回答偏好。<Button variant="link" onClick={() => preference.refetch()}>重试</Button></p>
  if (!preference.data) return <p>正在读取回答偏好…</p>
  return <section className="space-y-1">
    <label>默认回答详略
      <select className={style} value={preference.data.detail} disabled={update.isPending}
        onChange={event => update.mutate(event.target.value)}>{options}</select>
    </label>
    {update.isSuccess && update.data.detail === preference.data.detail &&
      <span className="ml-2 text-sm text-muted" role="status">已保存</span>}
    {update.isError && <p role="alert">未保存，请核对登录账号后重试。</p>}
    <p className="text-sm text-muted">仅影响新回答。提问时可以单独调整，不改变调查范围。</p>
  </section>
}

type Props = {
  identity: Identity; initial?: string; value?: string; change?: (value: string) => void; disabled?: boolean
}
export function DetailSelect({ identity, initial, value, change, disabled }: Props) {
  const preference = usePreference(identity)
  if (unavailable(preference.error)) return null
  const current = !preference.isError && preference.data?.detail
  return <label className="block">本题回答详略
    <select className={style} name="detail" disabled={disabled}
      {...(change ? { value, onChange: (event: React.ChangeEvent<HTMLSelectElement>) => change(event.target.value) }
        : { defaultValue: initial ?? '' })}>
      <option value="">账号默认{current && ' · ' + labels[current]}</option>
      {options}
    </select>
  </label>
}
