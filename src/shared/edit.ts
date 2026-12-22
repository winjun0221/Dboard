// Row edits → SQL: execution uses placeholders + params; preview inlines the values as text
import { beginSql, literal, maxParams, placeholder, qualify, quoteIdent } from './dialect'
import { features } from './features'
import { t } from './i18n'
import { isBin, type Cell, type Dialect, type RowChange, type TableKey, type TableRef, type ResultChanges, type ResultSource } from './types'

export interface Built {
  sql: string
  params: Cell[]
  /** UPDATE/DELETE must affect exactly one row (otherwise rolled back) */
  expectOne: boolean
  /** Row count of a multi-row INSERT (NULLs use no placeholder, so params cannot be counted) */
  rows?: number
}

class Params {
  list: Cell[] = []
  constructor(private d: Dialect) {}
  add(v: Cell): string {
    this.list.push(v)
    return placeholder(this.d, this.list.length)
  }
}

function where(d: Dialect, key: TableKey, values: Cell[], p: Params): string {
  if (key.kind === 'rowid') return `${features(d).rowid} = ${p.add(values[0])}`
  const parts: string[] = []
  key.columns.forEach((col, i) => {
    const v = values[i]
    // Binary cells only hold a prefix, so they cannot be compared (only occurs when matching on all columns)
    if (v !== null && isBin(v)) return
    parts.push(v === null ? `${quoteIdent(d, col)} IS NULL` : `${quoteIdent(d, col)} = ${p.add(v)}`)
  })
  if (parts.length === 0) throw new Error(t('행을 찾을 열이 없어요'))
  return parts.join(' AND ')
}

/** Keyless tables (matched on all columns) may have duplicate rows, so limit to one */
function limitOne(d: Dialect, key: TableKey, ref: TableRef, verb: 'UPDATE' | 'DELETE', setPart: string, cond: string): string {
  const t = qualify(d, ref)
  const head = verb === 'UPDATE' ? `UPDATE ${t} SET ${setPart}` : `DELETE FROM ${t}`
  if (key.kind !== 'all') return `${head} WHERE ${cond}`
  if (d === 'mysql') return `${head} WHERE ${cond} LIMIT 1`
  if (d === 'mssql') return verb === 'UPDATE' ? `UPDATE TOP (1) ${t} SET ${setPart} WHERE ${cond}` : `DELETE TOP (1) FROM ${t} WHERE ${cond}`
  if (d === 'postgres') return `${head} WHERE ctid = (SELECT ctid FROM ${t} WHERE ${cond} LIMIT 1)`
  if (d === 'oracle') return `${head} WHERE ${cond} AND ROWNUM = 1`
  if (d === 'firebird') return `${head} WHERE ${cond} ROWS 1`
  return `${head} WHERE ${cond}`
}

export function buildChange(d: Dialect, ref: TableRef, key: TableKey, c: RowChange): Built {
  const p = new Params(d)
  const tn = qualify(d, ref)
  if (c.op === 'insert') {
    const cols = Object.keys(c.values)
    if (cols.length === 0) {
      if (d === 'oracle') throw new Error(t('Oracle은 값이 하나도 없는 행을 넣을 수 없어요. 칸을 하나 이상 채워 주세요.'))
      return { sql: d === 'mysql' ? `INSERT INTO ${tn} () VALUES ()` : `INSERT INTO ${tn} DEFAULT VALUES`, params: [], expectOne: false }
    }
    const vals = cols.map((col) => p.add(c.values[col]))
    return { sql: `INSERT INTO ${tn} (${cols.map((x) => quoteIdent(d, x)).join(', ')}) VALUES (${vals.join(', ')})`, params: p.list, expectOne: false }
  }
  if (c.op === 'update') {
    const set = Object.keys(c.values).map((col) => `${quoteIdent(d, col)} = ${p.add(c.values[col])}`).join(', ')
    const cond = where(d, key, c.key, p)
    return { sql: limitOne(d, key, ref, 'UPDATE', set, cond), params: p.list, expectOne: true }
  }
  const cond = where(d, key, c.key, p)
  return { sql: limitOne(d, key, ref, 'DELETE', '', cond), params: p.list, expectOne: true }
}

/** Read one cell by key (value view: the grid only holds a binary prefix) */
export function selectCell(d: Dialect, ref: TableRef, key: TableKey, keyValues: Cell[], column: string): Built {
  const p = new Params(d)
  const cond = where(d, key, keyValues, p)
  const col = quoteIdent(d, column)
  const sql = d === 'mssql' ? `SELECT TOP (1) ${col} FROM ${qualify(d, ref)} WHERE ${cond}`
    : d === 'oracle' || d === 'firebird' ? `SELECT ${col} FROM ${qualify(d, ref)} WHERE ${cond} FETCH FIRST 1 ROWS ONLY`
    : `SELECT ${col} FROM ${qualify(d, ref)} WHERE ${cond} LIMIT 1`
  return { sql, params: p.list, expectOne: false }
}

/** Read whole rows by key */
export function selectRow(d: Dialect, ref: TableRef, key: TableKey, keyValues: Cell[], columns: string[]): Built {
  const p = new Params(d)
  const cond = where(d, key, keyValues, p)
  return { sql: `SELECT ${columns.map((c) => quoteIdent(d, c)).join(', ')} FROM ${qualify(d, ref)} WHERE ${cond}`, params: p.list, expectOne: true }
}

export function inlineParams(d: Dialect, b: Built): string {
  if (d === 'postgres' || d === 'duckdb') return b.sql.replace(/\$(\d+)/g, (_, n: string) => literal(d, b.params[Number(n) - 1] ?? null))
  if (d === 'mssql') return b.sql.replace(/@p(\d+)/g, (_, n: string) => literal(d, b.params[Number(n) - 1] ?? null))
  if (d === 'oracle') return b.sql.replace(/:(\d+)/g, (_, n: string) => literal(d, b.params[Number(n) - 1] ?? null))
  let i = 0
  // Skip quoted identifiers so a ? inside them is not replaced
  return b.sql.replace(/("(?:[^"]|"")*"|`(?:[^`]|``)*`)|\?/g, (m, quoted: string | undefined) => (quoted ? m : literal(d, b.params[i++] ?? null)))
}

export function previewChanges(d: Dialect, ref: TableRef, key: TableKey, changes: RowChange[]): string[] {
  const body = changesAsSql(d, ref, key, changes)
  if (!features(d).transactions) return body
  return [beginSql(d), ...body, 'COMMIT'].filter(Boolean)
}

/** Changes → SQL with inlined values and no transaction (for copying selected rows as SQL) */
export function changesAsSql(d: Dialect, ref: TableRef, key: TableKey, changes: RowChange[]): string[] {
  return changes.map((c) => inlineParams(d, buildChange(d, ref, key, c)))
}

/** CSV import: multi-row INSERT split to fit the placeholder limit; Oracle (through 19c) and Firebird lack multi-row VALUES, so one row each (the driver's insertMany batches execution) */
export function buildInsertMany(d: Dialect, ref: TableRef, columns: string[], rows: Cell[][]): Built[] {
  if (columns.length === 0 || rows.length === 0) return []
  const perStmt = d === 'oracle' || d === 'firebird' ? 1 : Math.max(1, Math.min(d === 'mssql' ? 1000 : 5000, Math.floor(maxParams(d) / columns.length)))
  const head = `INSERT INTO ${qualify(d, ref)} (${columns.map((c) => quoteIdent(d, c)).join(', ')}) VALUES `
  const out: Built[] = []
  for (let i = 0; i < rows.length; i += perStmt) {
    const p = new Params(d)
    const chunk = rows.slice(i, i + perStmt)
    // NULL as a literal, not a placeholder: SQL Server treats untyped NULL placeholders as nvarchar, which fails for binary/date columns
    const values = chunk.map((r) => '(' + columns.map((_, k) => (r[k] === null || r[k] === undefined ? 'NULL' : p.add(r[k]))).join(', ') + ')').join(', ')
    out.push({ sql: head + values, params: p.list, expectOne: false, rows: chunk.length })
  }
  return out
}

/** Edited cells of a query result: row → column index → new value */
export type CellEdits = Record<number, Record<number, Cell>>

export interface PendingRows {
  cells: CellEdits
  deleted: number[]
  /** New rows: column index → value */
  added: Record<number, Cell>[]
}

/** Changes by table column name, with the key and the values as shown; `rows` = result rows of the edits, in their order */
export function buildResultChanges(source: ResultSource, rows: Cell[][], p: PendingRows): { changes: ResultChanges; rows: number[] } {
  const shown = (row: number) => {
    const before: Record<string, Cell> = {}
    source.columns.forEach((c, i) => {
      if (c && !Object.hasOwn(before, c.name)) before[c.name] = rows[row][i]
    })
    return { key: source.key.map((k) => before[k]), before }
  }
  const named = (cells: Record<number, Cell>): Record<string, Cell> => Object.fromEntries(Object.entries(cells).flatMap(([i, v]) => {
    const c = source.columns[Number(i)]
    return c ? [[c.name, v]] : []
  }))
  const edited = Object.keys(p.cells).map(Number).filter((r) => !p.deleted.includes(r)).sort((a, b) => a - b)
  return {
    changes: {
      edits: edited.map((r) => ({ ...shown(r), values: named(p.cells[r]) })),
      deletes: [...p.deleted].sort((a, b) => a - b).map(shown),
      inserts: p.added.map(named),
    },
    rows: edited,
  }
}

export const resultChangesAsSql = (d: Dialect, source: ResultSource, c: ResultChanges): string[] => changesAsSql(d, source.ref, { kind: 'pk', columns: source.key }, [
  ...c.edits.map((e): RowChange => ({ op: 'update', key: e.key, values: e.values })),
  ...c.deletes.map((e): RowChange => ({ op: 'delete', key: e.key })),
  ...c.inserts.map((values): RowChange => ({ op: 'insert', values })),
])

/** Rows with the saved values filled in, wherever the same table column is shown */
export function patchRows(source: ResultSource, rows: Cell[][], saved: { row: number; values: Record<string, Cell> }[]): Cell[][] {
  const out = [...rows]
  for (const s of saved) out[s.row] = out[s.row].map((v, i) => { const n = source.columns[i]?.name; return n !== undefined && Object.hasOwn(s.values, n) ? s.values[n] : v })
  return out
}
