import { useQuery } from '@tanstack/react-query'
import { ChevronRight, Database, Eye, FolderTree, LayoutDashboard, Lock, ShieldAlert, SquareTerminal, Table2, Network } from 'lucide-react'
import { api } from '../api'
import { useWs } from '../ws'
import { t } from '../i18n'
import { DriverBadge } from './DriverBadge'

export function StatusBar() {
  const ws = useWs()
  const info = useQuery({ queryKey: ['app-info'], queryFn: () => api.appInfo() })
  const tab = ws.tabs.find((x) => x.id === ws.active)
  const conn = tab ? ws.conn(tab.connId) : undefined
  const isOn = !!tab && ws.connected.has(tab.connId)
  const connecting = !!tab && ws.connecting.has(tab.connId)

  const crumbs: { icon: typeof Database; text: string }[] = []
  if (tab && conn && tab.kind !== 'dash') {
    const db = tab.kind === 'table' ? tab.ref.db : tab.db
    const schema = tab.kind === 'table' ? tab.ref.schema : tab.schema
    if (db && conn.driver !== 'sqlite') crumbs.push({ icon: Database, text: db })
    if (schema) crumbs.push({ icon: FolderTree, text: schema })
    if (tab.kind === 'table') crumbs.push({ icon: tab.objKind === 'view' ? Eye : Table2, text: tab.newTable ? t('새 표') : tab.ref.table })
    else if (tab.kind === 'er') crumbs.push({ icon: Network, text: tab.focus ? t('ER: {name}', { name: tab.focus }) : 'ER' })
    else if (tab.kind === 'qb') crumbs.push({ icon: Network, text: t('쿼리 빌더') })
    else crumbs.push({ icon: SquareTerminal, text: tab.title })
  }

  return (
    <footer className="statusbar">
      <div className="crumbs">
        {tab && conn ? (
          <>
            <span className="crumb"><DriverBadge driver={conn.driver} size={12} />{conn.name}</span>
            {crumbs.map((c, i) => (
              <span key={i} className="crumb">
                <ChevronRight className="crumb-sep" />
                <c.icon />{c.text}
              </span>
            ))}
          </>
        ) : tab?.kind === 'dash' ? (
          <span className="crumb"><LayoutDashboard />{tab.title}</span>
        ) : (
          <span className="crumb muted">{t('열린 탭이 없어요')}</span>
        )}
      </div>
      <span className="spacer" />
      {conn?.production === true && <span className="status-item status-prod"><ShieldAlert />{t('운영 DB')}</span>}
      {conn?.readOnly === true && <span className="status-item"><Lock />{t('읽기 전용')}</span>}
      {tab && conn && (
        <span className={`status-item conn-state ${isOn ? 'on' : connecting ? 'busy' : ''}`}>
          <span className="state-dot" />
          {isOn ? t('연결됨') : connecting ? t('연결 중…') : t('연결 안 됨')}
        </span>
      )}
      <span className="status-item">{t('열린 연결 {n}개', { n: ws.connected.size })}</span>
      {info.data && <span className="status-item muted">DBoard {info.data.version}</span>}
    </footer>
  )
}
