import { useMemo, useRef, useState } from 'react'
import { BarChart3, Eraser, GitCompareArrows, LoaderCircle, Pin, ClipboardCopy, Download, ListPlus, Pencil, Plus, Save, TableProperties, Trash2, TriangleAlert, Undo2 } from 'lucide-react'
import { isBin, type Cell, type CsvWriteOptions, type Dialect, type SortKey, type StatementResult } from '../../../shared/types'
import { referencedTables } from '../../../shared/sql'
import { Grid, type GridHandle, type Sel } from './Grid'
import { RecordView, StatsText, selectionStats } from './GridExtras'
import { ResultChart } from './ResultChart'
import type { ChartConfig } from '../../../shared/dashboard'
import { ResultDiffDialog, type NamedResult } from '../dialogs/ResultDiffDialog'
import { ValueDialog } from '../dialogs/ValueDialog'
import { ExportDialog } from '../dialogs/ExportDialog'
import { api, errorText } from '../api'
import { useUi } from '../ui'
import { t } from '../i18n'
import { cellCopy, compareCells, fmtNum, formatMs, isNumericType } from '../format'
import { countPending, type ResultEditing } from '../resultEditing'

export function ResultView({ result, name, fetchAll, exportAll, dialect = 'sqlite', label, onPin, compareWith, editing, onDash, onTask }: {
  result: StatementResult
  name: string
  label?: string
  onPin?: () => void
  /** Adds the chart to a dashboard; missing if the query can't be one */
  onDash?: (c: ChartConfig) => void
  /** Saves the query and these file options as a task */
  onTask?: (o: CsvWriteOptions) => void
  compareWith?: NamedResult[]
  /** Missing where a result cannot be edited at all (pinned, plan, read-only connection) */
  editing?: ResultEditing
  dialect?: Dialect
  fetchAll: (() => void) | null
  exportAll: ((o: Parameters<typeof api.saveCsv>[3]) => Promise<void>) | null
}) {
  const ui = useUi()
  const grid = useRef<GridHandle>(null)
  const [sort, setSort] = useState<SortKey[]>([])
  const [sel, setSel] = useState<Sel | null>(null)
  const [record, setRecord] = useState(false)
  const [chart, setChart] = useState(false)
  const [recRow, setRecRow] = useState(0)
  const columns = useMemo(() => result.columns ?? [], [result])
  const order = useMemo(() => {
    const idx = result.rows.map((_, i) => i)
    if (!sort.length) return idx
    const keys = sort.map((s) => ({ c: columns.findIndex((x) => x.name === s.column), desc: s.desc })).filter((k) => k.c >= 0)
    const num = columns.map((c) => isNumericType(c.type))
    return idx.sort((a, b) => {
      for (const k of keys) {
        const d = compareCells(result.rows[a][k.c], result.rows[b][k.c], num[k.c])
        if (d) return k.desc ? -d : d
      }
      return a - b
    })
  }, [result, sort, columns])

  const onSort = (column: string, add: boolean) => {
    setSort((cur) => {
      const ex = cur.find((s) => s.column === column)
      const next = !ex ? { column, desc: false } : !ex.desc ? { column, desc: true } : null
      const rest = add ? cur.filter((s) => s.column !== column) : []
      return next ? [...rest, next] : rest
    })
  }

  const copyAll = () => {
    const lines = [columns.map((c) => c.name).join('\t'), ...order.map((r) => result.rows[r].map(cellCopy).join('\t'))]
    void api.copyText(lines.join('\r\n'))
    ui.notify(t('{n}행을 복사했어요', { n: fmtNum(result.rows.length) }), 'success')
  }

  const pending = editing?.state.pending
  const base = result.rows.length
  const rowCount = base + (pending?.added.length ?? 0)
  /** Row on screen → row of the result (added rows come after them) */
  const at = (r: number) => (r < base ? order[r] : r)
  const edit = (r: number) => (r < base ? pending?.cells[order[r]] : pending?.added[r - base])
  const cell = (r: number, c: number): Cell => {
    const row = edit(r)
    return row && c in row ? row[c] : r < base ? result.rows[order[r]][c] : null
  }
  const deleted = useMemo(() => new Set(pending?.deleted), [pending])
  const source = editing?.state.source
  const rowClass = (r: number) => (r >= base ? 'added' : deleted.has(order[r]) ? 'deleted' : '')
  const cellClass = (r: number, c: number) => (Object.hasOwn(edit(r) ?? {}, c) ? 'edited' : r >= base ? 'default' : '')
  const typed = useRef('')
  const canEdit = (r: number, c: number) => !!source?.columns[c]?.writable && !editing?.state.saving && !deleted.has(at(r))
  // The first edit asks the DB which table this is, then opens the cell
  const startEditing = async (r: number, c: number, initial?: string) => {
    if (!editing) return
    // Keep what is typed while the DB answers
    if (editing.state.loading) {
      typed.current += initial ?? ''
      return
    }
    typed.current = initial ?? ''
    if (!source && !(await editing.start())) return
    window.setTimeout(() => grid.current?.edit(r, c, typed.current || undefined), 30)
  }
  const denied = (r: number, c: number, initial?: string) => {
    if (!editing) return
    if (!source) return void startEditing(r, c, initial)
    if (!editing.state.saving && !deleted.has(at(r))) ui.notify(source.columns[c] ? t('이 열은 고칠 수 없어요 (계산 열·자동 번호이거나 같은 열이 앞에 또 있어요)') : t('식으로 만든 열이라 고칠 수 없어요'), 'warn')
  }
  const addRow = async () => {
    const src = source ?? await editing?.start()
    if (!editing || !src) return
    editing.add()
    setChart(false)
    if (record) return setRecRow(rowCount)
    const free = src.columns.findIndex((c) => c?.writable && !c.autoIncrement)
    const first = free >= 0 ? free : Math.max(0, src.columns.findIndex((c) => c?.writable))
    window.setTimeout(() => {
      grid.current?.select(rowCount, first)
      grid.current?.edit(rowCount, first)
    }, 30)
  }
  const rowsOf = (s: Sel) => Array.from({ length: s.r1 - s.r0 + 1 }, (_, i) => at(s.r0 + i))
  const removeRows = async (rows: number[]) => {
    if (rows.length && (source || await editing?.start())) editing?.remove(rows)
  }
  const changed = pending ? countPending(pending) : 0
  const stats = useMemo(() => selectionStats(sel, cell), [sel, order, pending, result])
  const openValue = (r: number, c: number) => {
    const v = cell(r, c)
    ui.open((close) => (
      <ValueDialog column={columns[c].name} type={columns[c].type} value={v} readOnly={!canEdit(r, c) || (v !== null && isBin(v))} onClose={close}
        onSubmit={(nv) => { editing?.set([[at(r), c, nv]]); close() }} />
    ))
  }

  const doExport = () => ui.open((close) => (
    <ExportDialog
      title={t('내보내기')}
      rows={result.rows.length}
      dialect={dialect}
      table={referencedTables(result.sql, dialect)[0] ?? ''}
      rerun={result.truncated ? { allowed: !!exportAll } : undefined}
      onClose={close}
      onSaveTask={onTask && ((o) => { close(); onTask(o) })}
      onSubmit={async (o, all) => {
        try {
          if (all && exportAll) await exportAll(o)
          else {
            const r = await api.saveCsv(name, columns.map((c) => c.name), order.map((i) => result.rows[i]), o)
            if (r) ui.notify(t('{n}행을 저장했어요: {path}', { n: fmtNum(r.rows), path: r.path }), 'success')
          }
          close()
        } catch (e) {
          ui.notify(errorText(e), 'error')
        }
      }}
    />
  ))

  return (
    <div className="result-view">
      <div className="result-bar toolbar">
        <span className="result-count"><b>{fmtNum(result.rows.length)}</b>{t('행')}</span>
        <span className="muted small">{formatMs(result.ms)}</span>
        {result.truncated && (
          <span className="chip warn" title={t('설정의 최대 행 수에서 끊었어요')}>
            <TriangleAlert />{t('처음 {n}행만 가져왔어요', { n: fmtNum(result.rows.length) })}
            {fetchAll && <button className="link" onClick={fetchAll}><ListPlus />{t('모두 가져오기')}</button>}
          </span>
        )}
        {editing && (source ? (
          <>
            <span className="bar-sep" />
            <button className="tbtn" onClick={() => void addRow()} disabled={editing.state.saving}><Plus />{t('행 추가')}</button>
            <button className="tbtn" onClick={() => { const s = grid.current?.selection(); void removeRows(record ? [at(recRow)] : s ? rowsOf(s) : []) }} disabled={editing.state.saving || chart}><Trash2 />{t('행 삭제')}</button>
            <button className="tbtn" onClick={editing.undo} disabled={!editing.state.undo.length || editing.state.saving} title={t('마지막 변경 되돌리기 (Ctrl+Z)')}><Undo2 />{t('되돌리기')}</button>
            <button className="tbtn" onClick={editing.discard} disabled={!changed || editing.state.saving} title={t('저장하지 않은 변경을 모두 버리기')}><Eraser />{t('모두 되돌리기')}</button>
            <button className={`tbtn ${changed ? 'primary' : ''}`} onClick={editing.save} disabled={!changed || editing.state.saving} title={t('실행할 SQL을 미리 보고 저장 (Ctrl+S)')}>
              {editing.state.saving ? <LoaderCircle className="spin" /> : <Save />}{changed ? t('저장 ({n})', { n: changed }) : t('저장')}
            </button>
          </>
        ) : (
          <button className="tbtn" onClick={() => void editing.start()} disabled={editing.state.loading} title={t('이 결과에서 바로 값을 고치고 행을 추가·삭제하기 — 칸을 더블클릭해도 돼요')}>
            {editing.state.loading ? <LoaderCircle className="spin" /> : <Pencil />}{t('고치기')}
          </button>
        ))}
        <span className="spacer" />
        {!record && !chart && <StatsText stats={stats} />}
        <button className={`tbtn ${chart ? 'on' : ''}`} title={t('결과를 막대·선·원·점 그래프로')} onClick={() => { setChart(!chart); setRecord(false) }}><BarChart3 />{t('차트')}</button>
        <button className={`tbtn ${record ? 'on' : ''}`} title={t('고른 행을 세로로 보기 (열 이름 · 값)')} onClick={() => {
          if (!record) setRecRow(sel?.r0 ?? 0)
          else window.setTimeout(() => grid.current?.select(recRow, sel?.c0 ?? 0), 30)
          setRecord(!record)
          setChart(false)
        }}><TableProperties />{t('세로 보기')}</button>
        {onPin && <button className="tbtn" onClick={onPin} title={t('이 결과를 고정해서 다음에 실행해도 남게')}><Pin />{t('고정')}</button>}
        {!!compareWith?.length && <button className="tbtn" title={t('다른 결과와 비교')} onClick={() => ui.open((close) => <ResultDiffDialog left={{ label: label ?? t('이 결과'), result }} others={compareWith} onClose={close} />)}><GitCompareArrows />{t('비교')}</button>}
        <button className="tbtn" onClick={copyAll} title={t('열 이름과 함께 전부 복사 (엑셀에 붙여 넣기 좋게 탭으로 구분)')}><ClipboardCopy />{t('복사')}</button>
        <button className="tbtn" onClick={doExport} title={t('CSV·엑셀·JSON 등으로 내보내기')}><Download />{t('내보내기')}</button>
      </div>
      {chart ? (
        <ResultChart columns={columns} rows={order.map((i) => result.rows[i])} name="chart" onAdd={onDash} />
      ) : record ? (
        <RecordView columns={columns} row={recRow} rowCount={rowCount} cell={cell} label={(r) => (r >= base ? '+' : String(r + 1))} cellClass={(r, c) => rowClass(r) || cellClass(r, c)} onRow={(r) => setRecRow(Math.max(0, Math.min(rowCount - 1, r)))} onOpen={openValue} />
      ) : (
      <Grid
        onSelect={setSel}
        handle={grid}
        columns={columns}
        rowCount={rowCount}
        cell={cell}
        rowLabel={(r) => (r >= base ? '+' : String(r + 1))}
        textOf={(r, c) => (r >= base && !Object.hasOwn(edit(r) ?? {}, c) ? (source?.columns[c] ? 'DEFAULT' : '') : undefined)}
        rowClass={rowClass}
        cellClass={cellClass}
        canEdit={canEdit}
        onEdit={(r, c, v) => editing?.set([[at(r), c, v]])}
        onEditDenied={editing && denied}
        onKey={(e, s) => {
          if (editing && e.key === 'Delete' && s) {
            void removeRows(rowsOf(s))
            return true
          }
          if (!source || !(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey) return false
          if (e.key === 'z' || e.key === 'Z') editing?.undo()
          else if (e.key === 's' || e.key === 'S') editing?.save()
          else return false
          return true
        }}
        sort={sort}
        onSort={onSort}
        widthKey={result.sql + '\u0000' + columns.map((c) => c.name).join('\u0000')}
        onMenu={(e, s) => ui.menu(e, [
          { label: t('복사'), icon: ClipboardCopy, hint: 'Ctrl+C', onClick: () => grid.current?.copy(false) },
          { label: t('열 이름과 함께 복사'), hint: 'Ctrl+Shift+C', onClick: () => grid.current?.copy(true) },
          s.r0 === s.r1 && s.c0 === s.c1 && { label: canEdit(s.r0, s.c0) ? t('값 보기·고치기…') : t('값 보기…'), icon: Pencil, onClick: () => openValue(s.r0, s.c0) },
          !!source && { label: t('NULL로'), onClick: () => {
            const list: [number, number, Cell][] = []
            for (let r = s.r0; r <= s.r1; r++) for (let c = s.c0; c <= s.c1; c++) if (canEdit(r, c)) list.push([at(r), c, null])
            editing?.set(list)
          } },
          editing && 'sep',
          editing && { label: t('행 추가'), icon: Plus, onClick: () => void addRow() },
          editing && { label: t('행 삭제'), icon: Trash2, hint: 'Delete', danger: true, onClick: () => void removeRows(rowsOf(s)) },
          !!editing && rowsOf(s).some((r) => pending?.cells[r] || deleted.has(r)) && { label: t('이 행 되돌리기'), icon: Undo2, onClick: () => editing.revert(rowsOf(s)) },
          'sep',
          { label: t('내보내기…'), icon: Download, onClick: doExport },
        ])}
      />
      )}
    </div>
  )
}
