// Unsaved edits of the query results in one editor tab (kept here so they survive switching between result tabs)
import { useState } from 'react'
import { isBin, type Cell, type Dialect, type DriverKind, type ResultSource, type StatementResult } from '../../shared/types'
import { buildResultChanges, patchRows, resultChangesAsSql, type PendingRows } from '../../shared/edit'
import { PreviewDialog } from './dialogs/PreviewDialog'
import { api, errorText } from './api'
import { cellText } from './format'
import { useUi } from './ui'
import { t } from './i18n'

export interface EditState {
  source: ResultSource | null
  loading: boolean
  saving: boolean
  pending: PendingRows
  undo: PendingRows[]
}

export interface ResultEditing {
  state: EditState
  /** Finds the table behind the result; tells the user why when it cannot be edited */
  start(): Promise<ResultSource | null>
  /** Rows past the end of the result are the added ones */
  set(list: [row: number, column: number, value: Cell][]): void
  add(): void
  remove(rows: number[]): void
  revert(rows: number[]): void
  undo(): void
  discard(): void
  save(): void
}

const NONE: PendingRows = { cells: {}, deleted: [], added: [] }
const EMPTY: EditState = { source: null, loading: false, saving: false, pending: NONE, undo: [] }

export const countPending = (p: PendingRows) => Object.keys(p.cells).filter((r) => !p.deleted.includes(Number(r))).length + p.deleted.length + p.added.length

const sameCell = (a: Cell, b: Cell) => (a === null || b === null ? a === b : !isBin(a) && !isBin(b) && cellText(a) === cellText(b))

export function useResultEdits(o: {
  connId: string
  tabId: string
  driver: DriverKind
  dialect: Dialect
  connName: string
  production: boolean
  manual: boolean
  maxRows: number
  /** Swap in the saved rows */
  onRows: (i: number, result: StatementResult) => void
  onUncommitted: () => void
}) {
  const ui = useUi()
  const [all, setAll] = useState<Record<number, EditState>>({})
  const patch = (i: number, p: Partial<EditState> | ((s: EditState) => Partial<EditState>)) => setAll((x) => {
    const s = x[i] ?? EMPTY
    return { ...x, [i]: { ...s, ...(typeof p === 'function' ? p(s) : p) } }
  })
  const change = (i: number, fn: (p: PendingRows) => PendingRows) => patch(i, (s) => (s.saving ? {} : { pending: fn(s.pending), undo: [...s.undo.slice(-200), s.pending] }))
  const unsaved = Object.values(all).reduce((n, s) => n + countPending(s.pending), 0)

  const editingFor = (i: number, sql: string, result: StatementResult): ResultEditing => {
    const state = all[i] ?? EMPTY
    const place = result.place ?? 0
    const base = result.rows.length
    return {
      state,
      start: async () => {
        if (state.loading) return null
        patch(i, { loading: true })
        try {
          const source = await api.resultSource(o.connId, o.tabId, place, sql, (result.columns ?? []).map((c) => c.name))
          patch(i, { source, loading: false })
          return source
        } catch (e) {
          patch(i, { loading: false })
          ui.notify(errorText(e), 'warn')
          return null
        }
      },
      set: (list) => {
        if (!list.length) return
        change(i, (p) => {
          const cells = { ...p.cells }
          const added = [...p.added]
          for (const [r, c, v] of list) {
            if (r >= base) {
              added[r - base] = { ...added[r - base], [c]: v }
              continue
            }
            const row = { ...cells[r] }
            if (sameCell(result.rows[r][c], v)) delete row[c]
            else row[c] = v
            if (Object.keys(row).length) cells[r] = row
            else delete cells[r]
          }
          return { ...p, cells, added }
        })
      },
      add: () => change(i, (p) => ({ ...p, added: [...p.added, {}] })),
      remove: (rows) => {
        if (!rows.length) return
        const fresh = new Set(rows.map((r) => r - base))
        change(i, (p) => ({ ...p, deleted: [...new Set([...p.deleted, ...rows.filter((r) => r < base)])], added: p.added.filter((_, k) => !fresh.has(k)) }))
      },
      revert: (rows) => change(i, (p) => ({
        ...p,
        cells: Object.fromEntries(Object.entries(p.cells).filter(([r]) => !rows.includes(Number(r)))),
        deleted: p.deleted.filter((r) => !rows.includes(r)),
      })),
      undo: () => patch(i, (s) => (s.undo.length && !s.saving ? { pending: s.undo[s.undo.length - 1], undo: s.undo.slice(0, -1) } : {})),
      discard: () => change(i, () => NONE),
      save: () => {
        const { source, pending } = state
        const n = countPending(pending)
        if (!source || state.saving || !n) return
        const list = buildResultChanges(source, result.rows, pending)
        const { edits, deletes, inserts } = list.changes
        let sqls: string[]
        try {
          sqls = resultChangesAsSql(o.dialect, source, list.changes)
        } catch (e) {
          return ui.notify(errorText(e), 'warn')
        }
        const expr = source.columns.some((c) => !c)
        const notes = [
          o.production && !o.manual ? t('운영 DB "{name}"에 바로 반영돼요 (자동 커밋).', { name: o.connName }) : '',
          o.manual ? t('수동 커밋이라 저장한 뒤 커밋을 눌러야 반영돼요.') : '',
          expr && !inserts.length ? t('식으로 만든 열의 값은 쿼리를 다시 실행해야 바뀌어요.') : '',
          inserts.length ? t('저장한 뒤 쿼리를 다시 실행해서 보여 줘요. 추가한 행이 조회 조건에 맞지 않으면 안 보일 수 있어요.') : '',
        ].filter(Boolean)
        ui.open((close) => (
          <PreviewDialog driver={o.driver} sql={sqls.join(';\n') + ';'} summary={`${source.ref.table} · ${t('수정 {u} · 추가 {i} · 삭제 {d}', { u: edits.length, i: inserts.length, d: deletes.length })}`} warn={notes.join(' ') || undefined} onClose={close}
            onSubmit={async () => {
              patch(i, { saving: true })
              try {
                const done = await api.applyResultEdits(o.connId, o.tabId, place, source.ref, list.changes, o.manual, sql, Math.min(1_000_000, Math.max(o.maxRows, base + inserts.length)))
                const gone = new Set(pending.deleted)
                o.onRows(i, done.result ?? { ...result, rows: patchRows(source, result.rows, list.rows.map((row, k) => ({ row, values: done.rows[k] }))).filter((_, r) => !gone.has(r)) })
                patch(i, { pending: NONE, undo: [], saving: false })
                if (!done.committed) o.onUncommitted()
                ui.notify(done.committed ? t('저장했어요 ({n}건)', { n }) : t('{n}행을 바꿨어요. 아직 커밋하지 않았어요.', { n }), 'success')
                if (inserts.length && !done.result) ui.notify(t('추가한 행을 보려면 쿼리를 다시 실행해 주세요.'), 'warn')
                close()
              } catch (e) {
                patch(i, { saving: false })
                ui.notify(errorText(e), 'error')
              }
            }} />
        ))
      },
    }
  }

  return { editingFor, unsaved, reset: () => setAll({}) }
}
