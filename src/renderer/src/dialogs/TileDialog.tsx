// Dashboard tile: query, place and chart settings with a preview; plus the small "Add to dashboard" dialog
import { useEffect, useRef, useState } from 'react'
import { LayoutDashboard, LoaderCircle, Play } from 'lucide-react'
import { MAX_TILES, newChart, tileStatement, type ChartConfig, type Dashboard, type DashTile } from '../../../shared/dashboard'
import { dialectOf, type AppSettings, type ConnectionInfo, type StatementResult } from '../../../shared/types'
import { api, errorText } from '../api'
import { Check, Dialog, Field } from '../components/Dialog'
import { ResultChart } from '../components/ResultChart'
import { SqlEditor } from '../components/SqlEditor'
import { useUi } from '../ui'
import { useCompletion } from '../api'
import { randomKey } from '../format'
import { t } from '../i18n'
import { TargetPicker, type Target } from './TargetPicker'

export function TileDialog({ tile, connections, start, settings, ensureConnected, onClose, onSubmit }: {
  /** Missing = a new one */
  tile?: DashTile
  connections: ConnectionInfo[]
  start: Target
  settings: AppSettings
  ensureConnected: (id: string) => Promise<boolean>
  onClose: () => void
  onSubmit: (x: Pick<DashTile, 'title' | 'connId' | 'db' | 'schema' | 'sql' | 'chart'>) => unknown
}) {
  const ui = useUi()
  const [title, setTitle] = useState(tile?.title ?? '')
  const [target, setTarget] = useState<Target>(tile ? { connId: tile.connId, db: tile.db, schema: tile.schema } : start)
  const [sql, setSql] = useState(tile?.sql ?? '')
  const [chart, setChart] = useState<ChartConfig>(tile?.chart ?? newChart())
  const [result, setResult] = useState<StatementResult | null>(null)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState('')
  const key = useRef('tile-' + randomKey())
  const conn = connections.find((c) => c.id === target.connId)
  const driver = conn?.driver ?? 'sqlite'
  const completion = useCompletion(target.connId, target.db, target.schema, !!conn && !!target.db)

  useEffect(() => {
    const k = key.current
    return () => void api.closeSession(k).catch(() => undefined)
  }, [])

  const run = async () => {
    if (!conn || running) return
    setRunning(true)
    setError('')
    try {
      if (await ensureConnected(conn.id)) setResult(await api.dashQuery(key.current, 0, conn.id, target.db, target.schema, sql))
    } catch (e) {
      setError(errorText(e))
    } finally {
      setRunning(false)
    }
  }
  // A saved tile shows its chart right away
  useEffect(() => {
    if (tile) void run()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const submit = async () => {
    try {
      const text = tileStatement(sql, dialectOf(driver))
      await onSubmit({ title: title.trim() || text.replace(/\s+/g, ' ').slice(0, 60), ...target, sql: sql.trim(), chart })
    } catch (e) {
      ui.notify(errorText(e), 'error')
    }
  }

  return (
    <Dialog title={tile ? t('차트 고치기') : t('차트 추가')} icon={LayoutDashboard} width={900} submitLabel={tile ? t('저장') : t('추가')} disabled={!conn || !sql.trim()} onClose={onClose} onSubmit={submit} className="tile-dialog">
      <Field label={t('제목')}><input value={title} maxLength={200} placeholder={t('비워 두면 SQL 앞부분')} onChange={(e) => setTitle(e.target.value)} /></Field>
      <div className="tile-target">
        <TargetPicker connections={connections} value={target} onChange={setTarget} ensureConnected={ensureConnected} />
        <span className="spacer" />
        <button type="button" className="tbtn run" onClick={() => void run()} disabled={!conn || !sql.trim() || running}>{running ? <LoaderCircle className="spin" /> : <Play />}{t('실행')}<kbd>Ctrl+Enter</kbd></button>
      </div>
      <div className="tile-sql"><SqlEditor initial={sql} driver={driver} schema={completion.data} templates={settings.templates} fontSize={12.5} placeholder={t('조회하는 문장 하나')} onChange={setSql} onRun={() => void run()} /></div>
      {error && <div className="banner error">{error}</div>}
      <div className="tile-preview">
        {result ? <ResultChart columns={result.columns ?? []} rows={result.rows} name={title || 'chart'} chart={chart} onChart={setChart} /> : <div className="center-fill muted">{running ? t('실행 중…') : t('실행하면 여기에 차트가 보여요')}</div>}
      </div>
    </Dialog>
  )
}

export function AddTileDialog({ dashboards, title: initial, onClose, onSubmit }: {
  dashboards: Dashboard[]
  title: string
  onClose: () => void
  onSubmit: (target: Dashboard, title: string, open: boolean) => unknown
}) {
  const [id, setId] = useState(dashboards.find((d) => d.tiles.length < MAX_TILES)?.id ?? '')
  const [name, setName] = useState(t('대시보드 {n}', { n: dashboards.length + 1 }))
  const [title, setTitle] = useState(initial)
  const [open, setOpen] = useState(true)
  return (
    <Dialog title={t('대시보드에 추가')} icon={LayoutDashboard} width={440} submitLabel={t('추가')} disabled={!title.trim() || (!id && !name.trim())} onClose={onClose}
      onSubmit={() => onSubmit(dashboards.find((d) => d.id === id) ?? { id: '', name: name.trim(), refresh: 0, tiles: [] }, title.trim(), open)}>
      <Field label={t('차트 제목')}><input value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} onFocus={(e) => e.target.select()} /></Field>
      <Field label={t('대시보드')}>
        <select value={id} aria-label={t('대시보드')} onChange={(e) => setId(e.target.value)}>
          {dashboards.map((d) => <option key={d.id} value={d.id} disabled={d.tiles.length >= MAX_TILES}>{d.name}</option>)}
          <option value="">{t('(새 대시보드)')}</option>
        </select>
      </Field>
      {!id && <Field label={t('새 대시보드 이름')}><input value={name} maxLength={200} onChange={(e) => setName(e.target.value)} /></Field>}
      <Check checked={open} onChange={setOpen}>{t('추가한 뒤 대시보드 열기')}</Check>
    </Dialog>
  )
}
