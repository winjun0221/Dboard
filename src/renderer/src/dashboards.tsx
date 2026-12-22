// Dashboards list (react-query) and the "Add to dashboard" flow
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { canTile, type ChartConfig, type Dashboard, type DashTile } from '../../shared/dashboard'
import { dialectOf, type ConnectionInfo } from '../../shared/types'
import { api, errorText } from './api'
import { useUi, type Ui } from './ui'
import { useWs } from './ws'
import { t } from './i18n'
import { ImportDashboardsDialog } from './dialogs/ImportDashboardsDialog'
import { RenameDialog } from './dialogs/RenameDialog'
import { AddTileDialog } from './dialogs/TileDialog'

const KEY = ['dashboards']

export const useDashboards = () => useQuery({ queryKey: KEY, queryFn: () => api.dashboards() })

/** Shown at once, then saved; a failed save puts the stored state back */
export async function saveDashboard(qc: QueryClient, ui: Ui, d: Dashboard): Promise<Dashboard | null> {
  if (d.id) qc.setQueryData<Dashboard[]>(KEY, (list) => list?.map((x) => (x.id === d.id ? d : x)))
  try {
    const saved = await api.saveDashboard(d)
    if (!d.id) qc.setQueryData<Dashboard[]>(KEY, (list) => [...(list ?? []), saved])
    return saved
  } catch (e) {
    ui.notify(errorText(e), 'error')
    await qc.invalidateQueries({ queryKey: KEY })
    return null
  }
}

export async function deleteDashboard(qc: QueryClient, id: string) {
  await api.deleteDashboard(id)
  qc.setQueryData<Dashboard[]>(KEY, (list) => list?.filter((x) => x.id !== id))
}

/** Asks for a name and opens the new, empty dashboard */
export function useNewDashboard() {
  const ui = useUi()
  const qc = useQueryClient()
  const ws = useWs()
  const n = useDashboards().data?.length ?? 0
  return () => ui.open((close) => (
    <RenameDialog title={t('새 대시보드')} label={t('이름')} current={t('대시보드 {n}', { n: n + 1 })} allowSame submitLabel={t('만들기')} onClose={close} onSubmit={(name) => {
      close()
      void saveDashboard(qc, ui, { id: '', name, refresh: 0, tiles: [] }).then((d) => d && ws.openDash(d))
    }} />
  ))
}

/** Dashboards to a file and back (another PC, a colleague) */
export function useDashFiles() {
  const ui = useUi()
  const qc = useQueryClient()
  const ws = useWs()
  return {
    /** null = all */
    exportDash: async (ids: string[] | null) => {
      try {
        const r = await api.exportDashboards(ids)
        if (r) ui.notify(t('대시보드 {n}개를 내보냈어요 (비밀번호·접속 주소는 빼고): {path}', { n: r.n, path: r.path }), 'success')
      } catch (e) {
        ui.notify(errorText(e), 'error')
      }
    },
    importDash: async () => {
      try {
        const file = await api.pickDashboards()
        if (!file) return
        ui.open((close) => (
          <ImportDashboardsDialog file={file} connections={ws.connections} onClose={close} onSubmit={async (list) => {
            try {
              const made = await api.importDashboards(list)
              qc.setQueryData<Dashboard[]>(KEY, (old) => [...(old ?? []), ...made])
              close()
              ui.notify(t('대시보드 {n}개를 가져왔어요', { n: made.length }), 'success')
              void ws.openDash(made[0])
            } catch (e) {
              ui.notify(errorText(e), 'error')
            }
          }} />
        ))
      } catch (e) {
        ui.notify(errorText(e), 'error')
      }
    },
  }
}

export const newTileId = () => crypto.randomUUID()

/** For a result: adds its query as a tile. Undefined when the query can't be one (changes data, several statements) */
export function useAddToDashboard(conn: ConnectionInfo | undefined, db: string, schema: string) {
  const ui = useUi()
  const qc = useQueryClient()
  const ws = useWs()
  return (sql: string, title: string) => {
    if (!conn || !canTile(sql, dialectOf(conn.driver))) return undefined
    return async (chart: ChartConfig) => {
      const list = await qc.fetchQuery({ queryKey: KEY, queryFn: () => api.dashboards() }).catch(() => [])
      ui.open((close) => (
        <AddTileDialog
          dashboards={list}
          title={title}
          onClose={close}
          onSubmit={async (target, name, open) => {
            const tile: DashTile = { id: newTileId(), title: name, connId: conn.id, db, schema, sql, chart, w: 6, h: 7 }
            const saved = await saveDashboard(qc, ui, { ...target, tiles: [...target.tiles, tile] })
            if (!saved) return
            close()
            if (open) void ws.openDash(saved)
            else ui.notify(t('대시보드에 추가했어요: {name}', { name: saved.name }), 'success')
          }}
        />
      ))
    }
  }
}
