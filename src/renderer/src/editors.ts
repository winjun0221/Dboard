// Lookup of open SQL editors: insert SQL from history into the current editor; run/cancel from the title bar SQL menu
import type { SqlEditorHandle } from './components/SqlEditor'

export interface EditorActions {
  run(mode: 'current' | 'script'): void
  cancel(): void
  running: boolean
  format(): void
  /** actual: really run the statement and measure it */
  explain(actual: boolean): void
  canMeasure: boolean
  commit(): void
  rollback(): void
  toggleManual(): void
  save(as: boolean): void
  saveTask(): void
  manual: boolean
  pending: number
}

const editors = new Map<string, SqlEditorHandle>()
const actions = new Map<string, EditorActions>()

export function registerEditor(id: string, h: SqlEditorHandle | null) {
  if (h) editors.set(id, h)
  else editors.delete(id)
}

export function registerActions(id: string, a: EditorActions | null) {
  if (a) actions.set(id, a)
  else actions.delete(id)
}

export const editorActions = (id: string | null) => (id ? actions.get(id) : undefined)

export function insertIntoEditor(id: string, sql: string): boolean {
  const h = editors.get(id)
  if (!h) return false
  const cur = h.text()
  h.insert((cur && !cur.endsWith('\n') ? '\n\n' : '') + sql)
  return true
}
