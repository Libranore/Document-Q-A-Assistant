import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { request } from '@/transport/api'

const endpoint = '/api/workbench/preferences'
export const themes = ['浅色', '深色', '跟随系统']
type Settings = { theme: string; favorites: string[]; folded: string[] }
type Change = { kind: 'theme'; value: string } | { kind: 'favorite' | 'fold'; value: string; enabled: boolean }

export function usePreferences(generation: string) {
  const client = useQueryClient()
  const queryKey = [generation, 'preferences']
  const headers = { 'X-Session-Generation': generation }
  const settings = useQuery<Settings>({
    queryKey, queryFn: async ({ signal }) => (await request(endpoint, { signal, headers })).json(),
  })
  const save = useMutation({
    scope: { id: generation + '/preferences' },
    mutationFn: async (change: Change): Promise<Settings> => (await request(endpoint, {
      headers: { ...headers, 'Content-Type': 'application/json' }, method: 'POST', body: JSON.stringify(change),
    })).json(),
    onSuccess: async updated => {
      await client.cancelQueries({ queryKey })
      client.setQueryData(queryKey, updated)
    },
  })
  return { settings, save }
}
