// Table maintenance: pick a DB-specific operation (update statistics, vacuum, check, rebuild indexes), run it and show results (e.g. check output table). Dialog, so no useWs: connections via props
import { useMemo, useState } from 'react'
import { CircleAlert, CircleCheck, LoaderCircle, Square, TriangleAlert, Wrench } from 'lucide-react'
import { maintenanceOps, maintenanceSql } from '../../../shared/maintenance'
import { dialectOf, type ConnectionInfo, type MaintResult, type TableRef } from '../../../shared/types'
import { api, errorText } from '../api'
import { Check, Dialog } from '../components/Dialog'
import { useUi } from '../ui'
import { t } from '../i18n'

const fmtCell = (v: unknown) => (v === null ? 'NULL' : typeof v === 'object' ? '0x…' : String(v))

export function MaintenanceDialog({ conn, target, onClose }: { conn: ConnectionInfo; target: TableRef; onClose: () => void }) {
  const ui = useUi()
  const d = dialectOf(conn.driver)
  const ops = maintenanceOps(d)
  const readOnly = conn.readOnly === true
  const [picked, setPicked] = useState<string[]>(() => {
    const first = ops.find((o) => !o.heavy && (!readOnly || !o.changes))
    return first ? [first.id] : []
  })
  const [running, setRunning] = useState(false)
  const [results, setResults] = useState<MaintResult[] | null>(null)
  const [error, setError] = useState('')
  const [tabKey] = useState(() => `maint-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6)}`)
  const name = [target.schema, target.table].filter(Boolean).join('.')

  const sql = useMemo(() => ops.filter((o) => picked.includes(o.id)).flatMap((o) => maintenanceSql(d, target, o.id)).join(';\n\n') + (picked.length ? ';' : ''), [ops, picked, d, target])

  const toggle = (id: string, on: boolean) => setPicked((p) => (on ? ops.filter((o) => o.id === id || p.includes(o.id)).map((o) => o.id) : p.filter((x) => x !== id)))

  const run = async () => {
    const chosen = ops.filter((o) => picked.includes(o.id))
    if (!chosen.length) return
    const heavy = chosen.filter((o) => o.heavy)
    if (heavy.length || conn.production === true) {
      const ok = await ui.confirm({
        title: t('유지 보수 실행'),
        message: [
          conn.production === true ? t('운영 DB예요.') : '',
          heavy.length ? t('{ops}은(는) 끝날 때까지 표를 잠가서 다른 작업이 기다릴 수 있어요.', { ops: heavy.map((o) => t(o.label)).join(', ') }) : '',
          t('{name}에 실행할까요?', { name }),
        ].filter(Boolean).join(' '),
        confirm: t('실행'),
        danger: heavy.length > 0,
      })
      if (!ok) return
    }
    setRunning(true)
    setError('')
    setResults(null)
    try {
      const r = await api.runMaintenance(conn.id, tabKey, target, chosen.map((o) => o.id))
      setResults(r)
      const failed = r.find((x) => x.error)
      ui.notify(failed ? t('유지 보수 중 오류가 났어요') : t('유지 보수를 마쳤어요: {name}', { name }), failed ? 'error' : 'success')
    } catch (e) {
      setError(errorText(e))
    } finally {
      setRunning(false)
    }
  }

  return (
    <Dialog
      title={t('유지 보수 — {name}', { name })}
      icon={Wrench}
      width={760}
      submitLabel={t('실행')}
      disabled={running || picked.length === 0}
      onClose={() => { if (!running) onClose() }}
      onSubmit={run}
      className="maint-dialog"
      footer={running ? <button type="button" className="btn" onClick={() => void api.cancelSql(tabKey)}><Square />{t('멈추기')}</button> : undefined}
    >
      <div className="maint-ops">
        {ops.map((o) => {
          const blocked = readOnly && o.changes
          return (
            <Check key={o.id} checked={picked.includes(o.id)} disabled={blocked || running} onChange={(v) => toggle(o.id, v)}>
              <b>{t(o.label)}</b>
              {o.heavy && <span className="tag warn"><TriangleAlert className="small-icon" />{t('표를 잠금')}</span>}
              {o.wholeDb && <span className="tag">{t('DB 전체')}</span>}
              {blocked && <span className="tag">{t('읽기 전용이라 못 함')}</span>}
              <span className="muted small"> — {t(o.desc)}</span>
            </Check>
          )
        })}
      </div>
      {picked.length > 0 && <pre className="maint-sql mono small" aria-label={t('실행할 SQL')}>{sql}</pre>}
      {running && <p className="with-icon muted"><LoaderCircle className="spin" />{t('실행하는 중… 큰 표는 오래 걸릴 수 있어요')}</p>}
      {error && <div className="banner error inline">{error}</div>}
      {results && (
        <div className="maint-results">
          {results.map((r) => {
            const op = ops.find((o) => o.id === r.op)
            const tables = r.results.filter((x) => x.columns && x.columns.length)
            return (
              <div key={r.op} className={`maint-result ${r.error ? 'fail' : 'ok'}`}>
                <div className="with-icon">
                  {r.error ? <CircleAlert className="err-icon" /> : <CircleCheck className="ok-icon" />}
                  <b>{op ? t(op.label) : r.op}</b>
                  <span className="muted small">{t('{ms}ms', { ms: r.ms })}</span>
                </div>
                {r.error && <p className="err small">{r.error}</p>}
                {tables.map((x, i) => (
                  <table key={i} className="info-table small">
                    <thead><tr>{x.columns!.map((c, k) => <th key={k}>{c.name}</th>)}</tr></thead>
                    <tbody>
                      {x.rows.slice(0, 200).map((row, k) => <tr key={k}>{row.map((v, j) => <td key={j} className="mono">{fmtCell(v)}</td>)}</tr>)}
                    </tbody>
                  </table>
                ))}
              </div>
            )
          })}
        </div>
      )}
    </Dialog>
  )
}
