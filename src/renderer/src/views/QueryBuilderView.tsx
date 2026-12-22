// Visual query builder tab: place tables on a canvas and pick columns to build a SELECT; the model is stored in the tab
import { useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import { useQueries, useQuery } from '@tanstack/react-query'
import { ArrowDown, ArrowUp, Copy, LoaderCircle, Play, Plus, SquareTerminal, Table2, Trash2, Workflow, X } from 'lucide-react'
import { buildQuery, emptyModel, newAlias, QB_AGGS, QB_OPS, type QbAgg, type QbJoinType, type QbModel, type QbOp } from '../../../shared/querybuilder'
import { dialectOf, type ColumnInfo, type StatementResult, type TableRef } from '../../../shared/types'
import { api, errorText } from '../api'
import { ResultView } from '../components/ResultView'
import { Tabs } from '../components/Dialog'
import { useWs, type QbTab } from '../ws'
import { useAddToDashboard } from '../dashboards'
import { useUi } from '../ui'
import { t } from '../i18n'

const BOX_W = 210
const HEAD_H = 28
const ROW_H = 22

export function QueryBuilderView({ tab }: { tab: QbTab }) {
  const ws = useWs()
  const ui = useUi()
  const conn = ws.conn(tab.connId)
  const d = dialectOf(conn?.driver ?? 'sqlite')
  const m: QbModel = tab.model ?? emptyModel()
  const setM = (next: QbModel) => ws.updateTab(tab.id, { model: next })
  const [panel, setPanel] = useState<'columns' | 'joins' | 'filters' | 'sql'>('columns')
  const [result, setResult] = useState<StatementResult | null>(null)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState('')
  const [drag, setDrag] = useState<{ alias: string; col: string; x: number; y: number } | null>(null)
  const canvas = useRef<HTMLDivElement>(null)

  const objects = useQuery({ queryKey: ['objects', tab.connId, tab.db, tab.schema], queryFn: () => api.objects(tab.connId, tab.db, tab.schema), enabled: ws.connected.has(tab.connId) })
  const colQs = useQueries({ queries: m.tables.map((x) => ({ queryKey: ['columns', tab.connId, x.ref.db, x.ref.schema, x.ref.table], queryFn: () => api.columns(tab.connId, x.ref), enabled: ws.connected.has(tab.connId) })) })
  const addToDash = useAddToDashboard(conn, tab.db, tab.schema)
  const colsOf = (alias: string): ColumnInfo[] => colQs[m.tables.findIndex((x) => x.alias === alias)]?.data ?? []
  const sql = useMemo(() => buildQuery(d, m), [d, m])

  const addTable = async (name: string) => {
    const ref: TableRef = { db: tab.db, schema: tab.schema, table: name }
    const alias = newAlias(m, name)
    const n = m.tables.length
    const next: QbModel = { ...m, tables: [...m.tables, { alias, ref, x: 24 + (n % 4) * (BOX_W + 50), y: 20 + Math.floor(n / 4) * 260 }] }
    try {
      const mine = await api.foreignKeys(tab.connId, ref)
      for (const fk of mine) {
        const other = m.tables.find((x) => x.ref.table === fk.ref.table && (x.ref.schema || '') === (fk.ref.schema || x.ref.schema || ''))
        if (other) fk.columns.forEach((c, i) => next.joins.push({ type: 'INNER', left: other.alias, leftCol: fk.refColumns[i], right: alias, rightCol: c }))
      }
      for (const x of m.tables) {
        for (const fk of await api.foreignKeys(tab.connId, x.ref)) {
          if (fk.ref.table !== name) continue
          fk.columns.forEach((c, i) => next.joins.push({ type: 'INNER', left: x.alias, leftCol: c, right: alias, rightCol: fk.refColumns[i] }))
        }
      }
    } catch {
      // Place the table even if foreign keys cannot be read
    }
    setM(next)
  }
  const pickTable = (e: ReactMouseEvent) => {
    const list = (objects.data ?? []).filter((o) => o.kind === 'table' || o.kind === 'view')
    if (!list.length) return ui.notify(t('표가 없어요'), 'info')
    ui.menu(e, list.map((o) => ({ label: o.name, icon: Table2, onClick: () => void addTable(o.name) })), { className: 'qb-menu' })
  }
  const removeTable = (alias: string) => setM({
    ...m,
    tables: m.tables.filter((x) => x.alias !== alias),
    columns: m.columns.filter((c) => c.alias !== alias),
    joins: m.joins.filter((j) => j.left !== alias && j.right !== alias),
    filters: m.filters.filter((f) => f.alias !== alias),
  })
  const toggleCol = (alias: string, column: string) => {
    const has = m.columns.some((c) => c.alias === alias && c.column === column)
    setM({ ...m, columns: has ? m.columns.filter((c) => !(c.alias === alias && c.column === column)) : [...m.columns, { alias, column, agg: '', as: '', sort: '' }] })
  }

  const startMove = (e: ReactMouseEvent, alias: string) => {
    e.preventDefault()
    const tb = m.tables.find((x) => x.alias === alias)!
    const sx = e.clientX - tb.x
    const sy = e.clientY - tb.y
    let cur = m
    const move = (ev: MouseEvent) => {
      cur = { ...cur, tables: cur.tables.map((x) => (x.alias === alias ? { ...x, x: Math.max(0, ev.clientX - sx), y: Math.max(0, ev.clientY - sy) } : x)) }
      ws.updateTab(tab.id, { model: cur })
    }
    const up = () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }
  const local = (e: { clientX: number; clientY: number }) => {
    const r = canvas.current!.getBoundingClientRect()
    return { x: e.clientX - r.left + canvas.current!.scrollLeft, y: e.clientY - r.top + canvas.current!.scrollTop }
  }
  const startJoin = (e: ReactMouseEvent, alias: string, col: string) => {
    e.preventDefault()
    e.stopPropagation()
    setDrag({ alias, col, ...local(e) })
    const move = (ev: MouseEvent) => setDrag((dd) => dd && { ...dd, ...local(ev) })
    const up = (ev: MouseEvent) => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      setDrag(null)
      const el = (document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null)?.closest<HTMLElement>('[data-qb-col]')
      const [a2, c2] = (el?.dataset.qbCol ?? '').split('\u0000')
      if (!a2 || a2 === alias) return
      setM({ ...m, joins: [...m.joins, { type: 'INNER', left: alias, leftCol: col, right: a2, rightCol: c2 }] })
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }
  const anchor = (alias: string, col: string, side: 'l' | 'r') => {
    const tb = m.tables.find((x) => x.alias === alias)
    if (!tb) return null
    const i = colsOf(alias).findIndex((c) => c.name === col)
    return { x: tb.x + (side === 'r' ? BOX_W : 0), y: tb.y + HEAD_H + (Math.max(0, i) + 0.5) * ROW_H }
  }

  const run = async () => {
    if (!sql) return
    setRunning(true)
    setError('')
    try {
      const r = await api.runSql(tab.connId, tab.id, tab.db, tab.schema, sql, 200, false)
      setResult(r[r.length - 1] ?? null)
    } catch (e) {
      setError(errorText(e))
      setResult(null)
    } finally {
      setRunning(false)
    }
  }

  const allCols = m.tables.flatMap((x) => colsOf(x.alias).map((c) => ({ alias: x.alias, column: c.name })))
  const upd = <K extends 'columns' | 'joins' | 'filters'>(key: K, i: number, patch: Partial<QbModel[K][number]>) =>
    setM({ ...m, [key]: (m[key] as QbModel[K][number][]).map((x, k) => (k === i ? { ...x, ...patch } : x)) })
  const del = (key: 'columns' | 'joins' | 'filters', i: number) => setM({ ...m, [key]: (m[key] as unknown[]).filter((_, k) => k !== i) })
  const moveCol = (i: number, dd: number) => {
    const list = [...m.columns]
    const [x] = list.splice(i, 1)
    list.splice(Math.max(0, Math.min(list.length, i + dd)), 0, x)
    setM({ ...m, columns: list })
  }

  if (!conn) return <div className="center-fill muted">{t('접속 정보를 찾지 못했어요')}</div>
  return (
    <div className={`qb-view ${result ? 'has-result' : ''}`}>
      <div className="toolbar qb-bar">
        <button type="button" className="tbtn" onClick={pickTable} disabled={!objects.data}><Plus />{t('표 추가')}</button>
        <label className="check"><input type="checkbox" checked={m.distinct} onChange={(e) => setM({ ...m, distinct: e.target.checked })} /><span>DISTINCT</span></label>
        <label className="qb-limit">{t('행 수 한도')}<input type="number" min={0} value={m.limit || ''} placeholder={t('없음')} onChange={(e) => setM({ ...m, limit: Math.max(0, Number(e.target.value) || 0) })} /></label>
        <span className="spacer" />
        <button type="button" className="tbtn run" onClick={() => void run()} disabled={!sql || running}>{running ? <LoaderCircle className="spin" /> : <Play />}{t('실행 (앞 200행)')}</button>
        <button type="button" className="tbtn" onClick={() => ws.openEditor(tab.connId, { db: tab.db, schema: tab.schema, text: sql + ';' })} disabled={!sql}><SquareTerminal />{t('편집기로 열기')}</button>
        <button type="button" className="tbtn" onClick={() => { setM(emptyModel()); setResult(null) }} disabled={!m.tables.length}><Trash2 />{t('모두 지우기')}</button>
      </div>
      <div className="qb-canvas" ref={canvas}>
        {!m.tables.length && <div className="center-fill muted"><Workflow />{t('"표 추가"로 표를 놓으세요. 외래 키로 이어진 표는 저절로 조인돼요.')}</div>}
        <svg className="qb-lines" width={Math.max(...m.tables.map((x) => x.x + BOX_W + 40), 400)} height={Math.max(...m.tables.map((x) => x.y + HEAD_H + colsOf(x.alias).length * ROW_H + 40), 300)}>
          {m.joins.map((j, i) => {
            const a = anchor(j.left, j.leftCol, 'r')
            const b = anchor(j.right, j.rightCol, 'l')
            if (!a || !b) return null
            const l = m.tables.find((x) => x.alias === j.left)!
            const r = m.tables.find((x) => x.alias === j.right)!
            // If the right table sits left of the left one, use the opposite edges
            const ax = r.x >= l.x + BOX_W / 2 ? a.x : a.x - BOX_W
            const bx = r.x >= l.x + BOX_W / 2 ? b.x : b.x + BOX_W
            const mid = (ax + bx) / 2
            return (
              <g key={i}>
                <path d={`M ${ax} ${a.y} C ${mid} ${a.y}, ${mid} ${b.y}, ${bx} ${b.y}`} fill="none" stroke="var(--accent)" strokeWidth={2} />
                <text x={mid} y={(a.y + b.y) / 2 - 4} textAnchor="middle" className="qb-join-label">{j.type === 'INNER' ? '=' : j.type}</text>
              </g>
            )
          })}
          {drag && (() => {
            const a = anchor(drag.alias, drag.col, 'r')
            return a && <line x1={a.x} y1={a.y} x2={drag.x} y2={drag.y} stroke="var(--accent)" strokeWidth={2} strokeDasharray="4 3" />
          })()}
        </svg>
        {m.tables.map((x) => {
          const cols = colsOf(x.alias)
          const all = m.columns.some((c) => c.alias === x.alias && c.column === '*')
          return (
            <div key={x.alias} className="qb-box" style={{ left: x.x, top: x.y, width: BOX_W }} aria-label={t('표 {name}', { name: x.ref.table })}>
              <div className="qb-head" style={{ height: HEAD_H }} onMouseDown={(e) => startMove(e, x.alias)}>
                <Table2 className="table-icon" />
                <b className="ellipsis">{x.ref.table}</b>
                <span className="muted mono">{x.alias}</span>
                <span className="spacer" />
                <button type="button" className={`qb-star ${all ? 'on' : ''}`} title={t('모든 열 (*)')} onMouseDown={(e) => e.stopPropagation()} onClick={() => toggleCol(x.alias, '*')}>*</button>
                <button type="button" className="icon-btn small" title={t('빼기')} aria-label={t('{name} 빼기', { name: x.ref.table })} onMouseDown={(e) => e.stopPropagation()} onClick={() => removeTable(x.alias)}><X /></button>
              </div>
              {cols.map((c) => {
                const on = m.columns.some((s) => s.alias === x.alias && s.column === c.name)
                return (
                  <div key={c.name} className={`qb-col ${on ? 'on' : ''}`} style={{ height: ROW_H }} data-qb-col={`${x.alias}\u0000${c.name}`}>
                    <label><input type="checkbox" checked={on} onChange={() => toggleCol(x.alias, c.name)} /><span className="ellipsis">{c.name}</span></label>
                    <span className="muted mono small ellipsis">{c.type}</span>
                    <span className="qb-dot" title={t('다른 표의 열로 끌어서 조인')} onMouseDown={(e) => startJoin(e, x.alias, c.name)} />
                  </div>
                )
              })}
              {!cols.length && <div className="qb-col muted" style={{ height: ROW_H }}><LoaderCircle className="spin small-icon" /></div>}
            </div>
          )
        })}
      </div>
      <div className="qb-bottom">
        <Tabs value={panel} onChange={setPanel} tabs={[
          { value: 'columns', label: t('고른 열 ({n})', { n: m.columns.length }) },
          { value: 'joins', label: t('조인 ({n})', { n: m.joins.length }) },
          { value: 'filters', label: t('조건 ({n})', { n: m.filters.length }) },
          { value: 'sql', label: 'SQL' },
        ]} />
        <div className="qb-panel">
          {panel === 'columns' && (
            m.columns.length ? (
              <table className="info-table">
                <thead><tr><th>{t('열|column')}</th><th>{t('집계')}</th><th>{t('결과 이름')}</th><th>{t('정렬')}</th><th /></tr></thead>
                <tbody>
                  {m.columns.map((c, i) => (
                    <tr key={i}>
                      <td className="mono">{c.alias}.{c.column}</td>
                      <td><select value={c.agg} onChange={(e) => upd('columns', i, { agg: e.target.value as QbAgg })} aria-label={t('집계')}>{QB_AGGS.map((a) => <option key={a} value={a}>{a || t('없음')}</option>)}</select></td>
                      <td><input value={c.as} onChange={(e) => upd('columns', i, { as: e.target.value })} placeholder={t('그대로')} aria-label={t('결과 이름')} /></td>
                      <td><select value={c.sort} onChange={(e) => upd('columns', i, { sort: e.target.value as '' | 'ASC' | 'DESC' })} aria-label={t('정렬')}><option value="">{t('없음')}</option><option value="ASC">{t('오름차순')}</option><option value="DESC">{t('내림차순')}</option></select></td>
                      <td className="nowrap">
                        <button type="button" className="icon-btn small" disabled={i === 0} onClick={() => moveCol(i, -1)} aria-label={t('위로')}><ArrowUp /></button>
                        <button type="button" className="icon-btn small" disabled={i === m.columns.length - 1} onClick={() => moveCol(i, 1)} aria-label={t('아래로')}><ArrowDown /></button>
                        <button type="button" className="icon-btn small" onClick={() => del('columns', i)} aria-label={t('빼기')}><X /></button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : <p className="muted small">{t('표의 열 왼쪽 칸을 누르면 여기에 들어와요. 고르지 않으면 모든 열(*)을 가져와요.')}</p>
          )}
          {panel === 'joins' && (
            m.joins.length ? (
              <table className="info-table">
                <tbody>
                  {m.joins.map((j, i) => (
                    <tr key={i}>
                      <td className="mono">{j.left}.{j.leftCol}</td>
                      <td><select value={j.type} onChange={(e) => upd('joins', i, { type: e.target.value as QbJoinType })} aria-label={t('조인 종류')}>
                        <option value="INNER">INNER JOIN</option><option value="LEFT">LEFT JOIN</option><option value="RIGHT">RIGHT JOIN</option><option value="FULL">FULL JOIN</option>
                      </select></td>
                      <td className="mono">{j.right}.{j.rightCol}</td>
                      <td><button type="button" className="icon-btn small" onClick={() => del('joins', i)} aria-label={t('빼기')}><X /></button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : <p className="muted small">{t('외래 키로 이어진 표는 저절로 조인돼요. 열 오른쪽 점을 다른 표의 열로 끌어 조인을 더할 수 있어요.')}</p>
          )}
          {panel === 'filters' && (
            <>
              {m.filters.map((f, i) => (
                <div key={i} className="qb-filter">
                  <select value={`${f.alias}\u0000${f.column}`} onChange={(e) => { const [alias, column] = e.target.value.split('\u0000'); upd('filters', i, { alias, column }) }} aria-label={t('조건 열')}>
                    {allCols.map((c) => <option key={c.alias + c.column} value={`${c.alias}\u0000${c.column}`}>{c.alias}.{c.column}</option>)}
                  </select>
                  <select value={f.op} onChange={(e) => upd('filters', i, { op: e.target.value as QbOp })} aria-label={t('비교')}>{QB_OPS.map((o) => <option key={o} value={o}>{o}</option>)}</select>
                  {f.op !== 'IS NULL' && f.op !== 'IS NOT NULL' && <input value={f.value} onChange={(e) => upd('filters', i, { value: e.target.value })} placeholder={f.op === 'IN' ? 'a, b, c' : f.op.includes('LIKE') ? '%abc%' : t('값 (:이름은 쿼리 변수)')} aria-label={t('값')} />}
                  <button type="button" className="icon-btn small" onClick={() => del('filters', i)} aria-label={t('빼기')}><X /></button>
                </div>
              ))}
              <button type="button" className="btn" disabled={!allCols.length} onClick={() => setM({ ...m, filters: [...m.filters, { ...allCols[0], op: '=', value: '' }] })}><Plus />{t('조건 추가')}</button>
            </>
          )}
          {panel === 'sql' && (
            <div className="qb-sql">
              <pre className="mono">{sql || t('(표를 놓으면 SQL이 만들어져요)')}</pre>
              {sql && <button type="button" className="btn" onClick={() => void api.copyText(sql + ';')}><Copy />{t('복사')}</button>}
            </div>
          )}
        </div>
        {error && <div className="banner error">{error}</div>}
        {result && <div className="qb-result"><ResultView result={result} name="query" dialect={d} fetchAll={null} exportAll={null} onDash={addToDash(result.sql, tab.model?.tables[0]?.ref.table ?? t('쿼리 빌더'))} /></div>}
      </div>
    </div>
  )
}
