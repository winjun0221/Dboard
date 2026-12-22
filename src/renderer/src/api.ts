import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { Api, AppSettings, TableRef } from '../../shared/types'
import { t } from './i18n'

declare global {
  interface Window {
    api: Api
  }
}

export const api = window.api

export const DEFAULT_SETTINGS: AppSettings = { theme: 'system', language: 'auto', zoom: 0, autoUpdate: true, maxRows: 500, pageSize: 200, editorFontSize: 13, confirmDangerous: true, queryParams: true, templates: [], autoLockMinutes: 0 }

export const useConnections = () => useQuery({ queryKey: ['connections'], queryFn: () => api.listConnections() })

// Zoom can also change from the main process (Ctrl +/-/0), so re-read on every mount
export const useSettings = () => useQuery({ queryKey: ['settings'], queryFn: () => api.settings(), refetchOnMount: 'always' })

// Explorer: second query-key slot is the connection id, so refreshConn(id) refetches only that connection
export const useDatabases = (connId: string, enabled: boolean) =>
  useQuery({ queryKey: ['databases', connId], queryFn: () => api.databases(connId), enabled })
export const useSchemas = (connId: string, db: string, enabled: boolean) =>
  useQuery({ queryKey: ['schemas', connId, db], queryFn: () => api.schemas(connId, db), enabled })
export const useObjects = (connId: string, db: string, schema: string, enabled: boolean) =>
  useQuery({ queryKey: ['objects', connId, db, schema], queryFn: () => api.objects(connId, db, schema), enabled })
export const useExtras = (connId: string, db: string, schema: string, enabled: boolean) =>
  useQuery({ queryKey: ['extras', connId, db, schema], queryFn: () => api.extraObjects(connId, db, schema), enabled })
export const useColumns = (connId: string, ref: TableRef, enabled: boolean) =>
  useQuery({ queryKey: ['columns', connId, ref.db, ref.schema, ref.table], queryFn: () => api.columns(connId, ref), enabled })
export const useIndexes = (connId: string, ref: TableRef, enabled: boolean) =>
  useQuery({ queryKey: ['indexes', connId, ref.db, ref.schema, ref.table], queryFn: () => api.indexes(connId, ref), enabled })
export const usePartitions = (connId: string, ref: TableRef, enabled: boolean) =>
  useQuery({ queryKey: ['partitions', connId, ref.db, ref.schema, ref.table], queryFn: () => api.partitions(connId, ref), enabled })
export const useTablespaces = (connId: string, enabled: boolean) =>
  useQuery({ queryKey: ['tablespaces', connId], queryFn: () => api.tablespaces(connId), enabled })
export const useCompletion = (connId: string, db: string, schema: string, enabled: boolean) =>
  useQuery({ queryKey: ['completion', connId, db, schema], queryFn: () => api.completion(connId, db, schema), enabled, retry: false })

export function useRefreshConn() {
  const qc = useQueryClient()
  return (connId: string) => {
    void qc.invalidateQueries({ predicate: (q) => q.queryKey[1] === connId && q.queryKey[0] !== 'connections' })
  }
}

export function errorText(e: unknown): string {
  const s = e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(e ?? '')
  // Avoid an empty error toast (main fills in text via errorMessage, but just in case it arrives empty)
  return s.trim() ? s : t('알 수 없는 오류예요 (자세한 내용이 없어요)')
}

export const useUpdateStatus = () =>
  useQuery({
    queryKey: ['update'],
    queryFn: () => api.updateStatus(),
    staleTime: 0,
    refetchInterval: (q) => (q.state.data?.state === 'downloading' || q.state.data?.state === 'checking' ? 1000 : 30_000),
  })
