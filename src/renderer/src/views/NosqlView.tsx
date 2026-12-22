// Redis keys and MongoDB collections as an editable table. Main builds the commands: BSON types and raw bytes are only known there
import { useEffect, useMemo, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { BarChart3, ClipboardCopy, CopyPlus, Download, Eraser, FileBraces, Filter, ListPlus, LoaderCircle, Lock, Pencil, Plus, RefreshCw, Save, Sigma, TableProperties, Timer, Trash2, Undo2, Upload, X } from 'lucide-react'
import { isBin, type Cell, type NosqlChange, type NosqlValue, type ObjectKind, type SortKey, type TableData, type TableRef } from '../../../shared/types'
import { api, errorText } from '../api'
import { setDirty, useWs } from '../ws'
import { useUi } from '../ui'
import { t } from '../i18n'
import { cellText, fmtNum, formatMs, formatTtl } from '../format'
import { useNosqlActions } from '../nosqlActions'
import { Grid, type GridHandle, type Sel } from '../components/Grid'
import { RecordView, StatsText, selectionStats } from '../components/GridExtras'
import { ResultChart } from '../components/ResultChart'
import { DocDialog, FieldDialog } from '../dialogs/NosqlDialogs'
import { PreviewDialog } from '../dialogs/PreviewDialog'
import { ValueDialog } from '../dialogs/ValueDialog'
import { joinPages } from './nosqlPage'

interface Pending {
  /** Row → field → new value */
  edits: Record<number, Record<string, NosqlValue>>
  deleted: number[]
  /** New Redis elements */
  added: Record<string, string>[]
}

interface Query {
  filter: string
  order: SortKey[]
}

const EMPTY: Pending = { edits: {}, deleted: [], added: [] }
const count = (p: Pending) => Object.keys(p.edits).filter((r) => !p.deleted.includes(Number(r))).length + p.deleted.length + p.added.length
/** BSON types that plain text can't be read back into */
const COMPLEX = new Set(['object', 'array', 'regex', 'timestamp', 'binData'])
const MAX_LIMIT = 100_000

/** Puts changes that were not saved back on the rows of a fresh page */
function carryOver(d: TableData, rest: NosqlChange[]): Pending {
  const at = new Map(d.nosql?.ids.map((id, i) => [id, i]))
  const p: Pending = { edits: {}, deleted: [], added: [] }
  for (const c of rest) {
    const r = c.op === 'insert' ? undefined : at.get(c.id)
    if (r === undefined) continue
    if (c.op === 'delete') p.deleted.push(r)
    else if (c.op === 'update') p.edits[r] = c.values
  }
  return p
}

export function NosqlView({ tabId, connId, target, objKind, active, reloadSeq }: {
  tabId: string
  connId: string
  target: TableRef
  objKind: ObjectKind
  active: boolean
  /** Reload when it changes */
  reloadSeq?: number
}) {
  const ws = useWs()
  const ui = useUi()
  const qc = useQueryClient()
  const actions = useNosqlActions()
  const conn = ws.conn(connId)
  const mongo = conn?.driver === 'mongodb'
  const [data, setData] = useState<TableData | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [filterInput, setFilterInput] = useState('')
  const [query, setQuery] = useState<Query>({ filter: '', order: [] })
  const [pending, setPending] = useState<Pending>(EMPTY)
  const [undo, setUndo] = useState<Pending[]>([])
  const [total, setTotal] = useState<number | null>(null)
  const [sel, setSel] = useState<Sel | null>(null)
  const [show, setShow] = useState<'grid' | 'record' | 'chart'>('grid')
  const [recRow, setRecRow] = useState(0)
  const grid = useRef<GridHandle>(null)
  const started = useRef(false)
  const lastSeq = useRef(reloadSeq)
  const isOn = ws.connected.has(connId)
  const connReadOnly = conn?.readOnly === true
  const readOnly = objKind === 'view' || connReadOnly
  const changes = count(pending)

  useEffect(() => {
    setDirty(tabId, changes > 0)
    return () => setDirty(tabId, false)
  }, [tabId, changes])

  /** keep: unsaved changes to put back; saved: the rows on screen are out of date even if this fails */
  const load = async (q: Query = query, o: { limit?: number; keep?: NosqlChange[]; saved?: boolean } = {}) => {
    if (!(await ws.ensureConnected(connId))) return
    setLoading(true)
    setError(null)
    try {
      const r = await api.tableData(connId, target, { ...q, offset: 0, limit: Math.min(MAX_LIMIT, o.limit ?? ws.settings.pageSize) })
      setData(r)
      setPending(o.keep ? carryOver(r, o.keep) : EMPTY)
      setUndo([])
      setTotal(null)
    } catch (e) {
      setError(errorText(e))
      if (o.saved) {
        setData(null)
        setPending(EMPTY)
        setUndo([])
      }
    } finally {
      setLoading(false)
    }
  }

  const loadMore = async () => {
    if (!data || !(await ws.ensureConnected(connId))) return
    setLoading(true)
    try {
      setData(joinPages(data, await api.tableData(connId, target, { ...query, offset: data.rows.length, limit: ws.settings.pageSize })))
    } catch (e) {
      setError(errorText(e))
    } finally {
      setLoading(false)
    }
  }

  // Load on first display so restored tabs don't all connect at once
  useEffect(() => {
    if (!active) return
    if (!started.current) {
      started.current = true
      lastSeq.current = reloadSeq
      void load()
    } else if (reloadSeq !== lastSeq.current) {
      lastSeq.current = reloadSeq
      void reload()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, reloadSeq])

  const discardOk = async () => changes === 0 || ui.confirm({ title: t('저장하지 않은 변경'), message: t('저장하지 않은 변경 {n}건을 버릴까요?', { n: changes }), confirm: t('버리기'), danger: true })

  const reload = async (q: Query = query) => {
    if (!(await discardOk())) return
    setQuery(q)
    await load(q)
  }

  const applyFilter = (filter: string) => {
    setFilterInput(filter)
    void reload({ ...query, filter })
  }

  const onSort = (column: string, add: boolean) => {
    const ex = query.order.find((s) => s.column === column)
    const next = !ex ? { column, desc: false } : !ex.desc ? { column, desc: true } : null
    const rest = add ? query.order.filter((s) => s.column !== column) : []
    void reload({ ...query, order: next ? [...rest, next] : rest })
  }

  const keyType = data?.nosql?.keyType ?? ''
  const elements = !mongo && keyType !== 'string' && keyType !== 'ReJSON-RL'
  const columns = useMemo(() => (data?.columns ?? []).map((c, i) => ({ name: c.name, type: c.type, pk: mongo ? c.name === '_id' : elements && i === 0 })), [data, mongo, elements])
  const base = data?.rows ?? []
  const rowCount = base.length + pending.added.length
  const deleted = new Set(pending.deleted)
  const idOf = (r: number) => data?.nosql?.ids[r] ?? ''
  const kindOf = (r: number, c: number) => data?.nosql?.kinds?.[r]?.[c] ?? ''
  const editOf = (r: number, c: number): NosqlValue | undefined => {
    const row = pending.edits[r]
    const name = columns[c]?.name ?? ''
    return row && Object.hasOwn(row, name) ? row[name] : undefined
  }
  const addedOf = (r: number, c: number): string | undefined => {
    const row = pending.added[r - base.length]
    const name = columns[c]?.name ?? ''
    return row && Object.hasOwn(row, name) ? row[name] : undefined
  }

  const cellAt = (r: number, c: number): Cell => {
    if (r >= base.length) return addedOf(r, c) ?? null
    const e = editOf(r, c)
    return !e ? base[r][c] : e.as === 'null' || e.as === 'unset' ? null : e.text
  }
  /** Text for cells that hold no value */
  const emptyText = (r: number, c: number): string | undefined => {
    if (r >= base.length) return addedOf(r, c) !== undefined ? undefined : keyType === 'stream' && c === 0 ? '*' : keyType === 'list' && c === 0 ? '+' : ''
    if (!mongo) return undefined
    const e = editOf(r, c)
    return (e ? e.as === 'unset' : kindOf(r, c) === '') ? t('없음|field') : undefined
  }

  /** Why a cell can't be changed at all */
  const locked = (r: number, c: number): string | null => {
    const name = columns[c]?.name ?? ''
    if (mongo) {
      if (name === '_id') return t('_id는 바꿀 수 없어요. 문서를 복제한 뒤 원래 문서를 지워 주세요.')
      if (!name || name.includes('.') || name.startsWith('$')) return t('이름에 . 이나 $가 들어간 필드는 "문서 고치기"에서 고쳐 주세요.')
      return null
    }
    if (keyType === 'list' && c === 0) return t('순번은 바꿀 수 없어요.')
    if (r >= base.length) return null
    if (keyType === 'stream') return t('스트림에 들어간 기록은 고칠 수 없어요. 지우고 새로 넣어 주세요.')
    const v = base[r][c]
    return v !== null && isBin(v) ? t('글이 아닌 값은 표에서 고칠 수 없어요. 명령 편집기를 써 주세요.') : null
  }
  /** Whether text typed in the cell is enough */
  const typable = (r: number, c: number) => {
    const v = cellAt(r, c)
    return !(typeof v === 'string' && v.includes('\n')) && editOf(r, c)?.as !== 'literal' && !COMPLEX.has(kindOf(r, c))
  }

  const change = (fn: (p: Pending) => Pending) => {
    setUndo((u) => [...u.slice(-200), pending])
    setPending(fn)
  }

  const isOriginal = (r: number, c: number, v: NosqlValue) => {
    const orig = base[r][c]
    if (v.as === 'text') return orig !== null && !isBin(orig) && !COMPLEX.has(kindOf(r, c)) && cellText(orig) === v.text
    return (v.as === 'null' && kindOf(r, c) === 'null') || (v.as === 'unset' && kindOf(r, c) === '')
  }

  const setValues = (cells: [number, number][], v: NosqlValue) => {
    const list = cells.filter(([r, c]) => !deleted.has(r) && !locked(r, c))
    if (readOnly || !list.length) return
    change((p) => {
      const edits = { ...p.edits }
      const added = [...p.added]
      for (const [r, c] of list) {
        const name = columns[c].name
        if (r >= base.length) {
          added[r - base.length] = { ...added[r - base.length], [name]: v.text }
          continue
        }
        const row = { ...edits[r] }
        if (isOriginal(r, c, v)) delete row[name]
        else row[name] = v
        if (Object.keys(row).length) edits[r] = row
        else delete edits[r]
      }
      return { ...p, edits, added }
    })
  }

  const deleteRows = (rows: number[]) => {
    if (readOnly || !rows.length || !(mongo || elements)) return
    const old = rows.filter((r) => r < base.length && idOf(r))
    const fresh = new Set(rows.map((r) => r - base.length))
    change((p) => ({ ...p, deleted: [...new Set([...p.deleted, ...old])], added: p.added.filter((_, i) => !fresh.has(i)) }))
  }

  const revertRows = (rows: number[]) => {
    const set = new Set(rows)
    change((p) => ({ ...p, edits: Object.fromEntries(Object.entries(p.edits).filter(([r]) => !set.has(Number(r)))), deleted: p.deleted.filter((r) => !set.has(r)) }))
  }

  const addRow = () => {
    if (readOnly || !elements) return
    change((p) => ({ ...p, added: [...p.added, {}] }))
    const at = columns.findIndex((_, c) => !(c === 0 && (keyType === 'list' || keyType === 'stream')))
    window.setTimeout(() => {
      grid.current?.select(rowCount, at)
      grid.current?.edit(rowCount, at)
    }, 30)
  }

  const doUndo = () => {
    if (!undo.length) return
    setPending(undo[undo.length - 1])
    setUndo((u) => u.slice(0, -1))
  }

  const buildChanges = (): NosqlChange[] => [
    ...Object.entries(pending.edits).filter(([r]) => !deleted.has(Number(r))).map(([rs, values]): NosqlChange => {
      const r = Number(rs)
      const seen = mongo ? Object.keys(values).map((name) => [name, base[r][columns.findIndex((c) => c.name === name)] ?? null]) : []
      return { op: 'update', id: idOf(r), values, before: Object.fromEntries(seen) }
    }),
    ...[...pending.deleted].sort((a, b) => a - b).map((r): NosqlChange => ({ op: 'delete', id: idOf(r) })),
    ...pending.added.map((values): NosqlChange => ({ op: 'insert', values })),
  ]

  const save = async () => {
    if (!data || !conn || !changes) return
    const list = buildChanges()
    let commands: string[]
    try {
      commands = (await api.nosqlChange(connId, target, list, true)).commands
    } catch (e) {
      ui.notify(errorText(e), 'error')
      return
    }
    const n = (op: NosqlChange['op']) => list.filter((x) => x.op === op).length
    const empties = elements && keyType !== 'stream' && !data.hasMore && !pending.added.length && pending.deleted.length === base.length
    ui.open((close) => (
      <PreviewDialog
        driver={conn.driver}
        sql={commands.join('\n')}
        summary={t('수정 {u} · 추가 {i} · 삭제 {d}', { u: n('update'), i: n('insert'), d: n('delete') })}
        warn={empties ? t('원소를 모두 지우면 키도 함께 사라져요.') : undefined}
        onClose={close}
        onSubmit={async () => {
          try {
            const r = await api.nosqlChange(connId, target, list, false)
            if (r.error) ui.notify(t('{n}건은 저장했고 다음 건에서 멈췄어요: {error}', { n: r.done, error: r.error }), 'error')
            else ui.notify(t('저장했어요 ({n}건)', { n: r.done }), 'success')
            close()
            if (!mongo) void qc.invalidateQueries({ queryKey: ['objects', connId] })
            await load(query, { limit: Math.max(ws.settings.pageSize, base.length), keep: list.slice(r.done), saved: true })
          } catch (e) {
            ui.notify(errorText(e), 'error')
          }
        }}
      />
    ))
  }

  const openValue = (r: number, c: number) => {
    const col = columns[c]
    if (!col) return
    const v = cellAt(r, c)
    const fixed = readOnly || deleted.has(r) || !!locked(r, c)
    const plain = v === null || isBin(v) ? '' : cellText(v)
    if (mongo && idOf(r)) {
      const kind = kindOf(r, c)
      ui.open((close) => (
        <FieldDialog connId={connId} target={target} id={idOf(r)} field={col.name} kind={kind} shown={plain} textOk={!COMPLEX.has(kind)} pending={editOf(r, c)} readOnly={fixed} onClose={close}
          onSubmit={(nv) => { setValues([[r, c]], nv); close() }} />
      ))
    } else {
      ui.open((close) => (
        <ValueDialog column={col.name} type={col.type} value={v ?? (fixed ? null : '')} nullable={false} readOnly={fixed} onClose={close}
          onSubmit={(nv) => { setValues([[r, c]], { as: 'text', text: nv === null ? '' : cellText(nv) }); close() }} />
      ))
    }
  }

  const onEditDenied = (r: number, c: number) => {
    if (readOnly || deleted.has(r)) return
    const why = locked(r, c)
    if (why) ui.notify(why, 'warn')
    else openValue(r, c)
  }

  const openDoc = (id: string | null, copyOf?: string) => {
    if (changes > 0 && !readOnly) {
      ui.notify(t('표에서 고친 내용을 먼저 저장하거나 되돌려 주세요.'), 'warn')
      return
    }
    ui.open((close) => (
      <DocDialog connId={connId} target={target} id={id} copyOf={copyOf} production={conn?.production === true} readOnly={readOnly} onClose={close} onSaved={(n) => {
        close()
        ui.notify(id === null ? t('문서 {n}개를 추가했어요', { n }) : t('문서를 저장했어요'), 'success')
        void load(query, { limit: Math.max(ws.settings.pageSize, base.length), saved: true })
      }} />
    ))
  }

  const filterBy = async (r: number, c: number) => {
    const name = columns[c].name
    try {
      const cond = kindOf(r, c) === '' ? '{ $exists: false }' : (await api.nosqlValue(connId, target, idOf(r), name)).text
      applyFilter(`{ ${JSON.stringify(name)}: ${cond} }`)
    } catch (e) {
      ui.notify(errorText(e), 'error')
    }
  }

  const copyDoc = async (r: number) => {
    try {
      await api.copyText((await api.nosqlDoc(connId, target, idOf(r))).text)
    } catch (e) {
      ui.notify(errorText(e), 'error')
    }
  }

  const countAll = async () => {
    try {
      setTotal(await api.countRows(connId, target, query.filter))
    } catch (e) {
      ui.notify(errorText(e), 'error')
    }
  }

  const rowsOf = (s: { r0: number; r1: number }) => Array.from({ length: s.r1 - s.r0 + 1 }, (_, i) => s.r0 + i)
  const cellsOf = (s: Sel) => rowsOf(s).flatMap((r) => Array.from({ length: s.c1 - s.c0 + 1 }, (_, i): [number, number] => [r, s.c0 + i]))
  const rowClass = (r: number) => (r >= base.length ? 'added' : deleted.has(r) ? 'deleted' : '')
  const cellClass = (r: number, c: number) => {
    const edited = r >= base.length ? addedOf(r, c) !== undefined : !!editOf(r, c)
    return `${edited ? 'edited' : ''} ${emptyText(r, c) === undefined ? '' : 'default'}`
  }
  const rowLabel = (r: number) => (r >= base.length ? '+' : String(r + 1))
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const stats = useMemo(() => selectionStats(sel, cellAt), [sel, pending, data])
  if (!conn) return null
  const ttl = data?.nosql?.ttl
  const selected = sel && sel.r0 < base.length && idOf(sel.r0) ? sel.r0 : null

  return (
    <div className="data-view">
      <div className="data-bar toolbar">
        {mongo ? (
          <div className="filter-box find">
            <Filter />
            <span className="kw">find</span>
            <input value={filterInput} onChange={(e) => setFilterInput(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') applyFilter(filterInput.trim()) }}
              placeholder={t('찾기 조건 (예: { age: { $gt: 30 } }) — Enter')} spellCheck={false} className="mono" />
            {query.filter && <button className="icon-btn small" title={t('조건 지우기')} onClick={() => applyFilter('')}><X /></button>}
          </div>
        ) : data && (
          <>
            <span className="chip mono" title={t('키의 종류')}>{keyType === 'ReJSON-RL' ? 'json' : keyType}</span>
            <button className="tbtn" disabled={readOnly} title={t('만료 시간 바꾸기')} onClick={() => actions.expire(conn, target)}><Timer />{ttl === null || ttl === undefined ? t('만료 없음') : t('{time} 뒤 만료', { time: formatTtl(ttl) })}</button>
          </>
        )}
        <button className="tbtn icon" title={t('새로고침')} onClick={() => void reload()}><RefreshCw className={loading ? 'spin' : ''} /></button>
        <span className="bar-sep" />
        {readOnly ? <span className="chip"><Lock />{connReadOnly ? t('읽기 전용 접속') : t('뷰는 읽기 전용')}</span> : (
          <>
            {mongo && <button className="tbtn" onClick={() => openDoc(null)} disabled={!data}><Plus />{t('문서 추가')}</button>}
            {elements && <button className="tbtn" onClick={addRow} disabled={!data}><Plus />{t('행 추가')}</button>}
            {(mongo || elements) && <button className="tbtn" onClick={() => { const s = grid.current?.selection(); if (s) deleteRows(rowsOf(s)) }} disabled={!data}><Trash2 />{mongo ? t('문서 삭제') : t('행 삭제')}</button>}
            <button className="tbtn" onClick={doUndo} disabled={!undo.length} title={t('마지막 변경 되돌리기 (Ctrl+Z)')}><Undo2 />{t('되돌리기')}</button>
            <button className="tbtn" onClick={() => change(() => EMPTY)} disabled={!changes} title={t('저장하지 않은 변경을 모두 버리기')}><Eraser />{t('모두 되돌리기')}</button>
            <button className={`tbtn ${changes ? 'primary' : ''}`} onClick={() => void save()} disabled={!changes} title={t('실행할 명령을 미리 보고 저장 (Ctrl+S)')}><Save />{changes ? t('저장 ({n})', { n: changes }) : t('저장')}</button>
          </>
        )}
        <span className="spacer" />
        <button className="tbtn" disabled={!data} title={mongo ? t('찾기 조건에 맞는 문서를 모두 파일로') : t('이 키의 원소를 모두 파일로')} onClick={() => void actions.exportData(conn, target, query)}><Download />{t('내보내기')}</button>
        {mongo && !readOnly && <button className="tbtn" title={t('JSON·CSV·엑셀 파일의 문서 넣기')} onClick={async () => { if (await discardOk()) await actions.importFile(conn, target.db, target.table) }}><Upload />{t('가져오기')}</button>}
        {mongo && <button className="tbtn" disabled={selected === null} onClick={() => selected !== null && openDoc(idOf(selected))}><FileBraces />{readOnly ? t('문서 보기') : t('문서 고치기')}</button>}
        <button className={`tbtn ${show === 'chart' ? 'on' : ''}`} disabled={!data} title={t('가져온 행을 막대·선·원·점 그래프로')} onClick={() => setShow(show === 'chart' ? 'grid' : 'chart')}><BarChart3 />{t('차트')}</button>
        <button className={`tbtn ${show === 'record' ? 'on' : ''}`} disabled={!data} title={t('고른 행을 세로로 보기 (열 이름 · 값)')} onClick={() => {
          if (show !== 'record') setRecRow(sel?.r0 ?? 0)
          else window.setTimeout(() => grid.current?.select(recRow, sel?.c0 ?? 0), 30)
          setShow(show === 'record' ? 'grid' : 'record')
        }}><TableProperties />{t('세로 보기')}</button>
      </div>
      {error && <div className="banner error">{error}</div>}
      {data && show === 'chart' ? (
        <ResultChart columns={data.columns} rows={base} name={target.table} />
      ) : data && show === 'record' ? (
        <RecordView columns={columns} row={recRow} rowCount={rowCount} cell={cellAt} label={rowLabel} onRow={(r) => setRecRow(Math.max(0, Math.min(rowCount - 1, r)))} onOpen={openValue} cellClass={(r, c) => rowClass(r) || cellClass(r, c)} />
      ) : data ? (
        <Grid
          onSelect={setSel}
          handle={grid}
          columns={columns}
          rowCount={rowCount}
          cell={cellAt}
          rowLabel={rowLabel}
          textOf={emptyText}
          rowClass={rowClass}
          cellClass={cellClass}
          sort={query.order}
          onSort={mongo ? onSort : undefined}
          widthKey={`${connId}:${target.db}:${target.table}:${columns.length}`}
          canEdit={(r, c) => !readOnly && !deleted.has(r) && !locked(r, c) && typable(r, c)}
          onEdit={(r, c, v) => setValues([[r, c]], { as: 'text', text: v === null ? '' : cellText(v) })}
          onEditDenied={onEditDenied}
          onKey={(e, s) => {
            const mod = e.ctrlKey || e.metaKey
            if (mod && (e.key === 'z' || e.key === 'Z')) { doUndo(); return true }
            if (mod && (e.key === 's' || e.key === 'S')) { void save(); return true }
            if (e.key === 'Delete' && s && !readOnly) { deleteRows(rowsOf(s)); return true }
            return false
          }}
          onMenu={(e, s) => {
            const { r0: r, c0: c } = s
            const col = columns[c]
            const one = r === s.r1 && c === s.c1 && !!col
            const saved = r < base.length
            const rows = rowsOf(s)
            const doc = mongo && saved && r === s.r1 && !!idOf(r)
            ui.menu(e, [
              { label: t('복사'), icon: ClipboardCopy, hint: 'Ctrl+C', onClick: () => grid.current?.copy(false) },
              { label: t('열 이름과 함께 복사'), hint: 'Ctrl+Shift+C', onClick: () => grid.current?.copy(true) },
              doc && { label: t('문서 통째로 복사'), onClick: () => void copyDoc(r) },
              doc && one && !COMPLEX.has(kindOf(r, c)) && !col.name.includes('.') && !col.name.startsWith('$') && { label: t('이 값으로 거르기'), icon: Filter, onClick: () => void filterBy(r, c) },
              one && { label: readOnly || locked(r, c) ? t('값 보기…') : t('값 보기·고치기…'), icon: Pencil, onClick: () => openValue(r, c) },
              doc && 'sep',
              doc && { label: readOnly ? t('문서 보기…') : t('문서 고치기…'), icon: FileBraces, onClick: () => openDoc(idOf(r)) },
              doc && !readOnly && { label: t('문서 복제…'), icon: CopyPlus, onClick: () => openDoc(null, idOf(r)) },
              mongo && !readOnly && 'sep',
              mongo && !readOnly && { label: t('NULL로'), onClick: () => setValues(cellsOf(s), { as: 'null', text: '' }) },
              mongo && !readOnly && { label: t('필드 없애기'), onClick: () => setValues(cellsOf(s), { as: 'unset', text: '' }) },
              (mongo || elements) && !readOnly && 'sep',
              elements && !readOnly && { label: t('행 추가'), icon: Plus, onClick: addRow },
              (mongo || elements) && !readOnly && { label: mongo ? t('문서 삭제') : t('행 삭제'), icon: Trash2, hint: 'Delete', danger: true, onClick: () => deleteRows(rows) },
              !readOnly && rows.some((x) => pending.edits[x] || deleted.has(x)) && { label: t('이 행 되돌리기'), icon: Undo2, onClick: () => revertRows(rows) },
            ])
          }}
        />
      ) : (
        <div className="center-fill">{loading ? <LoaderCircle className="spin big" /> : !isOn ? <button className="btn" onClick={() => void load()}>{t('연결해서 보기')}</button> : null}</div>
      )}
      <div className="data-foot">
        {data && (
          <>
            <span>{t('{n}행', { n: fmtNum(base.length) })}{data.hasMore ? '+' : ''}</span>
            {data.hasMore && <button className="link" onClick={() => void loadMore()} disabled={loading || pending.added.length > 0} title={pending.added.length > 0 ? t('추가한 행을 먼저 저장하거나 되돌려 주세요.') : undefined}><ListPlus />{t('다음 {n}행 더 가져오기', { n: ws.settings.pageSize })}</button>}
            <span className="sep-dot" />
            {total === null ? <button className="link" onClick={() => void countAll()}><Sigma />{t('전체 행 수 세기')}</button> : <span>{t('전체 {n}행', { n: fmtNum(total) })}</span>}
            <span className="sep-dot" />
            <span className="muted">{formatMs(data.ms)}</span>
            <span className="spacer" />
            {show !== 'record' && <StatsText stats={stats} />}
            {changes > 0 && <span className="pending-chip">{t('저장 안 한 변경 {n}건', { n: changes })}</span>}
          </>
        )}
      </div>
    </div>
  )
}
