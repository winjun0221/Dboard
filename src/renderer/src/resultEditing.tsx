// Unsaved edits of the query results in one editor tab (kept here so they survive switching between result tabs)
import { useState } from 'react'
import { isBin, type Cell, type Dialect, type DriverKind, type ResultSource, type StatementResult } from '../../shared/types'
import { buildEdits, changesAsSql, patchRows, type CellEdits } from '../../shared/edit'
import { PreviewDialog } from './dialogs/PreviewDialog'
import { api, errorText } from './api'
import { cellText } from './format'
import { useUi } from './ui'
import { t } from './i18n'

export interface EditState {
  source: ResultSource | null
  loading: boolean
  saving: boolean
  cells: CellEdits
  undo: CellEdits[]
}

export interface ResultEditing {
  state: EditState
  /** Finds the table behind the result; tells the user why when it cannot be edited */
  start(): Promise<boolean>
  set(list: [row: number, column: number, value: Cell][]): void
  undo(): void
  discard(): void
  save(): void
}

const EMPTY: EditState = { source: null, loading: false, saving: false, cells: {}, undo: [] }

const sameCell = (a: Cell, b: Cell) => (a === null || b === null ? a === b : !isBin(a) && !isBin(b) && cellText(a) === cellText(b))

export function useResultEdits(o: {
  connId: string
  tabId: string
  driver: DriverKind
  dialect: Dialect
  connName: string
  production: boolean
  manual: boolean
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
  const unsaved = Object.values(all).reduce((n, s) => n + Object.keys(s.cells).length, 0)

  const editingFor = (i: number, sql: string, result: StatementResult): ResultEditing => {
    const state = all[i] ?? EMPTY
    const place = result.place ?? 0
    return {
      state,
      start: async () => {
        if (state.loading) return false
        patch(i, { loading: true })
        try {
          const source = await api.resultSource(o.connId, o.tabId, place, sql, (result.columns ?? []).map((c) => c.name))
          patch(i, { source, loading: false })
          return true
        } catch (e) {
          patch(i, { loading: false })
          ui.notify(errorText(e), 'warn')
          return false
        }
      },
      set: (list) => {
        if (!list.length || state.saving) return
        patch(i, (s) => {
          const cells = { ...s.cells }
          for (const [r, c, v] of list) {
            const row = { ...cells[r] }
            if (sameCell(result.rows[r][c], v)) delete row[c]
            else row[c] = v
            if (Object.keys(row).length) cells[r] = row
            else delete cells[r]
          }
          return { cells, undo: [...s.undo.slice(-200), s.cells] }
        })
      },
      undo: () => patch(i, (s) => (s.undo.length && !s.saving ? { cells: s.undo[s.undo.length - 1], undo: s.undo.slice(0, -1) } : {})),
      discard: () => patch(i, (s) => ({ cells: {}, undo: [...s.undo.slice(-200), s.cells] })),
      save: () => {
        const { source } = state
        if (!source || state.saving || !Object.keys(state.cells).length) return
        const list = buildEdits(source, result.rows, state.cells)
        const sqls = changesAsSql(o.dialect, source.ref, { kind: 'pk', columns: source.key }, list.map((x) => ({ op: 'update', key: x.edit.key, values: x.edit.values })))
        const expr = source.columns.some((c) => !c)
        const notes = [
          o.production && !o.manual ? t('운영 DB "{name}"에 바로 반영돼요 (자동 커밋).', { name: o.connName }) : '',
          o.manual ? t('수동 커밋이라 저장한 뒤 커밋을 눌러야 반영돼요.') : '',
          expr ? t('식으로 만든 열의 값은 쿼리를 다시 실행해야 바뀌어요.') : '',
        ].filter(Boolean)
        ui.open((close) => (
          <PreviewDialog driver={o.driver} sql={sqls.join(';\n') + ';'} summary={t('{table} · {n}행 수정', { table: source.ref.table, n: list.length })} warn={notes.join(' ') || undefined} onClose={close}
            onSubmit={async () => {
              patch(i, { saving: true })
              try {
                const done = await api.applyResultEdits(o.connId, o.tabId, place, source.ref, list.map((x) => x.edit), o.manual)
                o.onRows(i, { ...result, rows: patchRows(source, result.rows, list.map((x, k) => ({ row: x.row, values: done.rows[k] }))) })
                patch(i, { cells: {}, undo: [], saving: false })
                if (!done.committed) o.onUncommitted()
                ui.notify(done.committed ? t('저장했어요 ({n}건)', { n: list.length }) : t('{n}행을 고쳤어요. 아직 커밋하지 않았어요.', { n: list.length }), 'success')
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
