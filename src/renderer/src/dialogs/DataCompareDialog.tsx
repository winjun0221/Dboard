// Data compare: match rows of this table (source) and a target table (other connection or DB type too) by key and show differences,
// then apply to the target (one transaction) or generate SQL. Dialog, so no useWs: connections and functions come via props
import { useEffect, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ArrowRight, FileCode2, GitCompareArrows, ListChecks, LoaderCircle, Save, Square } from 'lucide-react'
import { saveTaskFlow } from '../components/TasksPanel'
import { dialectOf, isBin, type Cell, type ConnectionInfo, type DataCompareApply, type DataCompareResult, type DataDiffRow, type TableRef } from '../../../shared/types'
import { features } from '../../../shared/features'
import { api, errorText } from '../api'
import { Check, Dialog, Field, Tabs } from '../components/Dialog'
import { TargetPicker, type Target } from './TargetPicker'
import { fmtNum } from '../format'
import { useUi } from '../ui'
import { t } from '../i18n'

const show = (v: Cell | undefined) => (v === undefined ? '' : v === null ? 'NULL' : isBin(v) ? '0x' + v.bin.toUpperCase() + (v.bin.length < v.size * 2 ? '…' : '') : String(v))

export function DataCompareDialog({ conn, source, connections, ensureConnected, openEditor, onClose }: {
  conn: ConnectionInfo
  source: TableRef
  connections: ConnectionInfo[]
  ensureConnected: (id: string) => Promise<boolean>
  openEditor: (connId: string, db: string, schema: string, text: string) => void
  onClose: () => void
}) {
  const ui = useUi()
  const [target, setTarget] = useState<Target>({ connId: conn.id, db: source.db, schema: source.schema })
  const [table, setTable] = useState(source.table)
  const [key, setKey] = useState<string[] | null>(null)
  const [busy, setBusy] = useState<'' | 'compare' | 'apply'>('')
  const [error, setError] = useState('')
  const [res, setRes] = useState<DataCompareResult | null>(null)
  const [view, setView] = useState<DataDiffRow['kind']>('insert')
  const [opts, setOpts] = useState<DataCompareApply>({ insert: true, update: true, delete: false })
  const [tabKey] = useState(() => `dcmp-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6)}`)

  const cols = useQuery({ queryKey: ['columns', conn.id, source.db, source.schema, source.table], queryFn: () => api.columns(conn.id, source) })
  const pk = useMemo(() => (cols.data ?? []).filter((c) => c.pk).map((c) => c.name), [cols.data])
  const keyCols = key ?? pk
  const tables = useQuery({ queryKey: ['objects', target.connId, target.db, target.schema], queryFn: () => api.objects(target.connId, target.db, target.schema), enabled: !!target.connId })
  const tconn = connections.find((c) => c.id === target.connId)
  const canApply = !!tconn && tconn.readOnly !== true && features(dialectOf(tconn.driver)).editRows

  // On close, discard the comparison result main kept
  useEffect(() => () => { if (res) void api.dropDataCompare(res.token) }, [res])

  const dst: TableRef = { db: target.db, schema: target.schema, table: table.trim() }
  const srcName = [source.db, source.schema, source.table].filter(Boolean).join('.')
  const dstName = [tconn?.name, dst.db, dst.schema, dst.table].filter(Boolean).join(' / ')

  const compare = async () => {
    if (!dst.table) return setError(t('대상 표 이름을 적어 주세요'))
    if (!keyCols.length) return setError(t('원본 표에 기본 키가 없어요. 행을 맞출 열을 골라 주세요.'))
    setBusy('compare')
    setError('')
    setRes(null)
    try {
      const r = await api.compareData(conn.id, source, target.connId, dst, { key: key ?? [], columns: [] }, tabKey)
      setRes(r)
      setView(r.inserts ? 'insert' : r.updates ? 'update' : r.deletes ? 'delete' : 'insert')
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy('')
    }
  }

  const total = res ? (opts.insert ? res.inserts : 0) + (opts.update ? res.updates : 0) + (opts.delete ? res.deletes : 0) : 0

  const apply = async () => {
    if (!res || !total) return
    const ok = await ui.confirm({
      title: t('대상에 적용'),
      message: [
        tconn?.production === true ? t('운영 DB예요.') : '',
        t('{table}에 넣기 {i} · 고치기 {u} · 지우기 {d}건을 한 트랜잭션으로 실행할까요?', { table: dstName, i: fmtNum(opts.insert ? res.inserts : 0), u: fmtNum(opts.update ? res.updates : 0), d: fmtNum(opts.delete ? res.deletes : 0) }),
      ].filter(Boolean).join(' '),
      confirm: t('적용'),
      danger: opts.delete && res.deletes > 0,
    })
    if (!ok) return
    setBusy('apply')
    setError('')
    try {
      const r = await api.applyDataCompare(res.token, opts, tabKey)
      ui.notify(t('적용했어요: 넣기 {i} · 고치기 {u} · 지우기 {d}', { i: fmtNum(r.inserted), u: fmtNum(r.updated), d: fmtNum(r.deleted) }), 'success')
      setRes(null)
      await compare()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy('')
    }
  }

  const asSql = async () => {
    if (!res) return
    try {
      const sql = await api.dataCompareSql(res.token, opts)
      openEditor(target.connId, target.db, target.schema, sql)
    } catch (e) {
      setError(errorText(e))
    }
  }
  const saveSql = async () => {
    if (!res) return
    try {
      const f = await api.saveDataCompareSql(res.token, opts)
      if (f) ui.notify(t('저장했어요: {file}', { file: f }), 'success')
    } catch (e) {
      setError(errorText(e))
    }
  }

  const rows = res?.sample.filter((x) => x.kind === view) ?? []
  const count = res ? { insert: res.inserts, update: res.updates, delete: res.deletes }[view] : 0

  return (
    <Dialog
      title={t('데이터 비교 — {table}', { table: srcName })}
      icon={GitCompareArrows}
      width={1000}
      className="dcmp-dialog"
      submitLabel={res ? t('대상에 적용') : t('비교')}
      disabled={!!busy || (res ? !canApply || !total || res.tooMany : !dst.table)}
      onClose={() => { if (!busy) onClose() }}
      onSubmit={res ? apply : compare}
      footer={
        <div className="dcmp-foot">
          {busy && <button type="button" className="btn" onClick={() => void api.cancelSql(tabKey)}><Square />{t('멈추기')}</button>}
          {!busy && <button type="button" className="btn" disabled={!dst.table} title={t('이 비교(와 적용 설정)를 작업으로 저장해 옆 칸 "작업" 탭에서 다시 실행')} onClick={() => void saveTaskFlow(ui, { kind: 'compare', compare: { srcConn: conn.id, src: source, dstConn: target.connId, dst, key: key ?? [], apply: opts } }, t('{table} 데이터 비교', { table: source.table }))}><ListChecks />{t('작업으로 저장')}</button>}
          {res && !busy && (
            <>
              <button type="button" className="btn" onClick={() => void compare()}><GitCompareArrows />{t('다시 비교')}</button>
              <button type="button" className="btn" disabled={!total || res.tooMany} onClick={() => void asSql()}><FileCode2 />{t('SQL로 열기')}</button>
              <button type="button" className="btn" disabled={!total || res.tooMany} onClick={() => void saveSql()}><Save />{t('SQL 파일로 저장')}</button>
            </>
          )}
        </div>
      }
    >
      <div className="dcmp-sides">
        <div>
          <div className="section-label">{t('원본')}</div>
          <div className="mono">{conn.name} / {srcName}</div>
        </div>
        <ArrowRight className="muted" />
        <div className="grow">
          <div className="section-label">{t('대상')}</div>
          <TargetPicker connections={connections} value={target} onChange={(v) => { setTarget(v); setRes(null) }} ensureConnected={ensureConnected} />
          <Field label={t('대상 표')}>
            <input value={table} onChange={(e) => { setTable(e.target.value); setRes(null) }} list="dcmp-tables" className="mono" spellCheck={false} />
            <datalist id="dcmp-tables">{(tables.data ?? []).filter((o) => o.kind === 'table').map((o) => <option key={o.name} value={o.name} />)}</datalist>
          </Field>
        </div>
      </div>

      <Field label={t('행을 맞출 열')} hint={key === null ? (pk.length ? t('기본 키로 맞춰요. 다른 열로 맞추려면 고르세요.') : t('기본 키가 없어요: 겹치지 않는 열을 골라 주세요.')) : t('고른 열의 값이 같으면 같은 행으로 봐요.')}>
        <div className="dcmp-keys">
          {(cols.data ?? []).map((c) => (
            <Check key={c.name} checked={keyCols.includes(c.name)} disabled={!!busy} onChange={(v) => { setKey((v ? [...keyCols, c.name] : keyCols.filter((x) => x !== c.name))); setRes(null) }}>
              <span className="mono">{c.name}</span>
            </Check>
          ))}
          {cols.isLoading && <LoaderCircle className="spin" />}
        </div>
      </Field>

      {busy === 'compare' && <p className="with-icon muted"><LoaderCircle className="spin" />{t('두 표를 읽어 맞춰 보는 중… 큰 표는 오래 걸릴 수 있어요')}</p>}
      {busy === 'apply' && <p className="with-icon muted"><LoaderCircle className="spin" />{t('대상에 적용하는 중…')}</p>}
      {error && <div className="banner error inline">{error}</div>}

      {res && (
        <>
          <div className="dcmp-summary" aria-label={t('비교 결과')}>
            <span>{t('원본 {s}행 · 대상 {d}행', { s: fmtNum(res.sourceRows), d: fmtNum(res.targetRows) })}</span>
            <span className="chip same">{t('같음 {n}', { n: fmtNum(res.same) })}</span>
            <Check checked={opts.insert} onChange={(v) => setOpts({ ...opts, insert: v })} disabled={!!busy}><span className="chip ins">{t('원본에만 {n} → 넣기', { n: fmtNum(res.inserts) })}</span></Check>
            <Check checked={opts.update} onChange={(v) => setOpts({ ...opts, update: v })} disabled={!!busy}><span className="chip upd">{t('다름 {n} → 고치기', { n: fmtNum(res.updates) })}</span></Check>
            <Check checked={opts.delete} onChange={(v) => setOpts({ ...opts, delete: v })} disabled={!!busy}><span className="chip del">{t('대상에만 {n} → 지우기', { n: fmtNum(res.deletes) })}</span></Check>
          </div>
          {res.tooMany && <div className="banner warn inline">{t('차이가 너무 많아서 적용·SQL은 할 수 없어요. 데이터 옮기기를 써 주세요.')}</div>}
          {!canApply && tconn && <p className="muted small">{tconn.readOnly === true ? t('대상이 읽기 전용 접속이라 적용할 수 없어요. SQL로 만들 수는 있어요.') : t('이 DB는 행을 하나씩 고칠 수 없어서 적용할 수 없어요. SQL로 만들 수는 있어요.')}</p>}
          {(res.ignored.source.length > 0 || res.ignored.target.length > 0) && (
            <p className="muted small">{t('비교하지 않은 열 (한쪽에만 있거나 계산 열): {cols}', { cols: [...res.ignored.source.map((c) => t('원본 {c}', { c })), ...res.ignored.target.map((c) => t('대상 {c}', { c }))].join(', ') })}</p>
          )}
          <Tabs value={view} onChange={setView} tabs={[
            { value: 'insert', label: t('원본에만 ({n})', { n: fmtNum(res.inserts) }) },
            { value: 'update', label: t('다름 ({n})', { n: fmtNum(res.updates) }) },
            { value: 'delete', label: t('대상에만 ({n})', { n: fmtNum(res.deletes) }) },
          ]} />
          <div className="dcmp-rows">
            <table className="info-table">
              <thead><tr>{res.columns.map((c, i) => <th key={c} className={i < res.keyCount ? 'key' : ''}>{c}</th>)}</tr></thead>
              <tbody>
                {rows.map((r, k) => {
                  const vals = r.kind === 'delete' ? r.target! : r.source!
                  return (
                    <tr key={k} className={r.kind}>
                      {vals.map((v, i) => {
                        const changed = r.changed.includes(i)
                        return (
                          <td key={i} className={`mono ${i < res.keyCount ? 'key' : ''} ${changed ? 'changed' : ''}`} title={changed ? t('대상: {v}', { v: show(r.target?.[i]) }) : undefined}>
                            {show(v)}
                            {changed && <div className="was">{show(r.target?.[i])}</div>}
                          </td>
                        )
                      })}
                    </tr>
                  )
                })}
                {rows.length === 0 && <tr><td colSpan={res.columns.length} className="muted">{t('차이가 없어요')}</td></tr>}
              </tbody>
            </table>
          </div>
          {count > rows.length && <p className="muted small">{t('앞 {n}행만 보여요 (전체 {total}행)', { n: rows.length, total: fmtNum(count) })}</p>}
        </>
      )}
    </Dialog>
  )
}
