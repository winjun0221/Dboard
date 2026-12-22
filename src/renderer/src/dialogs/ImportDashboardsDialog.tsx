// Dashboards from a file: which ones, and which connection here stands for each one there. A dialog, so no useWs
import { useState } from 'react'
import { ArrowRight, LayoutDashboard } from 'lucide-react'
import { matchConns, remapDashboards, type Dashboard, type DashFile } from '../../../shared/dashboard'
import { dialectOf, type ConnectionInfo } from '../../../shared/types'
import { Check, Dialog } from '../components/Dialog'
import { DriverBadge } from '../components/DriverBadge'
import { t } from '../i18n'

export function ImportDashboardsDialog({ file, connections, onClose, onSubmit }: { file: DashFile; connections: ConnectionInfo[]; onClose: () => void; onSubmit: (list: Dashboard[]) => Promise<void> }) {
  const [off, setOff] = useState<Set<number>>(new Set())
  const [map, setMap] = useState(() => matchConns(file.connections, connections))
  const chosen = file.dashboards.filter((_, i) => !off.has(i))
  const used = new Set(chosen.flatMap((d) => d.tiles.map((x) => x.connId)))
  const toggle = (i: number, on: boolean) => {
    const next = new Set(off)
    if (on) next.delete(i)
    else next.add(i)
    setOff(next)
  }
  return (
    <Dialog title={t('대시보드 가져오기')} icon={LayoutDashboard} width={620} submitLabel={t('{n}개 가져오기', { n: chosen.length })} disabled={!chosen.length} onClose={onClose} onSubmit={() => onSubmit(remapDashboards(chosen, map))}>
      <div className="dash-import">
        {file.dashboards.map((d, i) => (
          <Check key={i} checked={!off.has(i)} onChange={(v) => toggle(i, v)}>{d.name} <span className="muted small">{t('차트 {n}개', { n: d.tiles.length })}</span></Check>
        ))}
      </div>
      {file.connections.some((c) => used.has(c.id)) && (
        <div className="dash-conns">
          <h4>{t('차트가 쓸 접속')}</h4>
          {file.connections.filter((c) => used.has(c.id)).map((c) => (
            <div key={c.id} className="dash-conn">
              <span className="ellipsis"><DriverBadge driver={c.driver} size={14} /> {c.name}</span>
              <ArrowRight />
              <select value={map[c.id] ?? ''} aria-label={t('{name} 대신 쓸 접속', { name: c.name })} onChange={(e) => setMap({ ...map, [c.id]: e.target.value })}>
                <option value="">{t('나중에 고르기')}</option>
                {connections.filter((x) => dialectOf(x.driver) === dialectOf(c.driver)).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
              </select>
            </div>
          ))}
        </div>
      )}
      <p className="muted small">{t('차트에는 SQL이 들어 있고, 대시보드를 열면 저절로 조회해요. 믿을 수 있는 파일만 가져오세요.')}</p>
    </Dialog>
  )
}
