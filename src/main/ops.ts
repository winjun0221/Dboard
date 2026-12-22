// Table data view/edit, CSV export/import (no Electron, so tests use it directly)
import fs from 'node:fs'
import path from 'node:path'
import { readJson, readXlsx } from './tabular'
import { countSql, selectAll, selectPage } from '../shared/dialect'
import { features } from '../shared/features'
import { buildChange, selectCell } from '../shared/edit'
import { decodeText, detectDelimiter, detectEncoding, parseCsv } from '../shared/csv'
import { writeExport } from './export'
import { t } from '../shared/i18n'
import type { Cell, CsvPreview, CsvReadOptions, CsvWriteOptions, DataQuery, ImportOptions, RowChange, SortKey, TableData, TableKey, TableRef } from '../shared/types'
import { elapsed, type Session } from './drivers/base'
import type { Live } from './conn'
import { errorMessage } from './errors'

const keyCache = new Map<string, TableKey>()
/** Import: rows inserted per batch (a failure reports which rows) */
const IMPORT_CHUNK = 5000
const keyId = (live: Live, ref: TableRef) => `${live.config.id}\u0000${ref.db}\u0000${ref.schema}\u0000${ref.table}`

/** Row-identifying columns: primary key → SQLite rowid → all columns */
export async function tableKey(live: Live, ref: TableRef, refresh = false): Promise<TableKey> {
  const id = keyId(live, ref)
  const cached = keyCache.get(id)
  if (cached && !refresh) return cached
  const s = await live.metaSession(ref.db)
  const cols = await live.mod.columns(s, ref)
  if (cols.length === 0) throw new Error(t('표를 찾지 못했어요: {name}', { name: ref.table }))
  const pk = cols.filter((c) => c.pk).map((c) => c.name)
  let key: TableKey
  if (pk.length) key = { kind: 'pk', columns: pk }
  else if (features(live.mod.dialect).rowid) {
    // Views have no rowid (SQLite _rowid_, DuckDB rowid, Oracle ROWID)
    const objs = await live.mod.objects(s, ref.db, ref.schema, { showSystem: true })
    const isView = objs.find((o) => o.name === ref.table)?.kind === 'view'
    key = isView ? { kind: 'all', columns: cols.map((c) => c.name) } : { kind: 'rowid', columns: [] }
  } else key = { kind: 'all', columns: cols.map((c) => c.name) }
  keyCache.set(id, key)
  return key
}

export async function tableData(live: Live, ref: TableRef, q: DataQuery): Promise<TableData> {
  const t0 = performance.now()
  if (live.mod.nosql) {
    const r = await live.mod.nosql.data(await live.metaSession(ref.db), ref, q)
    return { ...r, rowids: null, key: { kind: 'all', columns: [] }, ms: elapsed(t0) }
  }
  const key = await tableKey(live, ref, q.offset === 0)
  const s = await live.metaSession(ref.db)
  const withRowid = key.kind === 'rowid'
  const r = await s.query(selectPage(live.mod.dialect, ref, q, withRowid))
  let columns = r.columns
  let rows = r.rows
  let rowids: Cell[] | null = null
  if (withRowid) {
    rowids = rows.map((x) => x[0])
    rows = rows.map((x) => x.slice(1))
    columns = columns.slice(1)
  }
  const hasMore = rows.length > q.limit
  if (hasMore) {
    rows = rows.slice(0, q.limit)
    rowids = rowids?.slice(0, q.limit) ?? null
  }
  return { columns, rows, rowids, hasMore, key, ms: elapsed(t0) }
}

export async function countRows(live: Live, ref: TableRef, filter: string): Promise<number> {
  if (live.mod.nosql) return live.mod.nosql.count(await live.metaSession(ref.db), ref, filter)
  const s = await live.metaSession(ref.db)
  const r = await s.query(countSql(live.mod.dialect, ref, filter))
  return Number(r.rows[0]?.[0] ?? 0)
}

/** Saves changes in one transaction; if an UPDATE/DELETE touches other than one row, everything is rolled back */
export async function applyChanges(live: Live, ref: TableRef, changes: RowChange[]): Promise<number> {
  if (changes.length === 0) return 0
  const key = await tableKey(live, ref)
  const s = await live.metaSession(ref.db)
  const d = live.mod.dialect
  return s.transaction(async (tx) => {
    let n = 0
    for (const c of changes) {
      const b = buildChange(d, ref, key, c)
      const affected = await tx.exec(b.sql, b.params)
      if (b.expectOne && affected !== null && affected !== 1) {
        throw new Error(affected === 0
          ? t('바꿀 행을 찾지 못해서 저장하지 않았어요. 다른 곳에서 바뀌었을 수 있어요. 새로고침한 뒤 다시 해 주세요.')
          : t('한 행만 바뀌어야 하는데 {n}행이 바뀌려고 해서 저장하지 않았어요.', { n: affected }))
      }
      n++
    }
    return n
  })
}

/** Full cell value (binary up to limit bytes) */
export async function cellValue(live: Live, ref: TableRef, keyValues: Cell[], column: string, limit: number): Promise<Cell> {
  const key = await tableKey(live, ref)
  const s = await live.metaSession(ref.db)
  const b = selectCell(live.mod.dialect, ref, key, keyValues, column)
  const r = await s.query(b.sql, b.params, limit)
  if (r.rows.length === 0) throw new Error(t('행을 찾지 못했어요. 새로고침한 뒤 다시 해 주세요.'))
  return r.rows[0][0]
}

export function saveRowsCsv(file: string, columns: string[], rows: Cell[][], o: CsvWriteOptions): Promise<number> {
  return writeExport(file, o, async (onColumns, onRows) => {
    onColumns(columns)
    for (let i = 0; i < rows.length; i += 2000) await onRows(rows.slice(i, i + 2000))
    return rows.length
  })
}

export function exportSql(s: Session, sql: string, file: string, o: CsvWriteOptions): Promise<number> {
  return writeExport(file, { ...o, dialect: s.dialect }, (onColumns, onRows) => s.stream(sql, (cols) => onColumns(cols.map((c) => c.name)), onRows))
}

export async function exportTable(live: Live, ref: TableRef, filter: string, order: SortKey[], file: string, o: CsvWriteOptions): Promise<number> {
  const s = await live.metaSession(ref.db)
  if (live.mod.nosql) return live.mod.nosql.export(s, ref, filter, order, file, o)
  return exportSql(s, selectAll(live.mod.dialect, ref, filter, order), file, o)
}

export const MAX_CSV = 512 * 1024 * 1024

/** Reads the import file by extension: Excel (xlsx), JSON or CSV */
export function readTable(file: string, o: CsvReadOptions) {
  const size = fs.statSync(file).size
  if (size > MAX_CSV) throw new Error(t('CSV 파일이 너무 커요 (512MB까지)'))
  const ext = path.extname(file).toLowerCase()
  if (ext === '.xlsx' || ext === '.json') {
    const r = ext === '.xlsx' ? readXlsx(fs.readFileSync(file), o.sheet ?? 0, o.header) : readJson(fs.readFileSync(file), o.header)
    return { format: ext.slice(1) as 'xlsx' | 'json', sheets: r.sheets, encoding: 'utf8' as const, delimiter: ',' as const, headers: r.headers, rows: r.rows }
  }
  const bytes = fs.readFileSync(file)
  const encoding = o.encoding === 'auto' ? detectEncoding(bytes) : o.encoding
  const text = decodeText(bytes, encoding)
  const delimiter = o.delimiter === 'auto' ? detectDelimiter(text) : o.delimiter
  const all = parseCsv(text, delimiter)
  const width = Math.max(0, ...all.slice(0, 1000).map((r) => r.length))
  const headers = o.header && all.length ? all[0] : Array.from({ length: width }, (_, i) => t('열 {n}', { n: i + 1 }))
  const rows = o.header ? all.slice(1) : all
  return { format: 'csv' as const, sheets: undefined, encoding, delimiter, headers, rows }
}

export function previewCsv(file: string, o: CsvReadOptions, name: string): CsvPreview {
  const r = readTable(file, o)
  r.rows = r.rows.filter((row) => row.some((v) => v !== ''))
  return { format: r.format, ...(r.sheets ? { sheets: r.sheets } : {}), path: file, name, encoding: r.encoding, delimiter: r.delimiter, headers: r.headers, rows: r.rows.slice(0, 50), total: r.rows.length }
}

export async function importCsv(live: Live, ref: TableRef, file: string, o: ImportOptions): Promise<number> {
  const r = readTable(file, o)
  const picks = o.mapping.map((col, i) => ({ col, i })).filter((m): m is { col: string; i: number } => !!m.col)
  if (picks.length === 0) throw new Error(t('넣을 열을 하나 이상 골라 주세요'))
  const seen = new Set<string>()
  for (const p of picks) {
    if (seen.has(p.col)) throw new Error(t('같은 열을 두 번 골랐어요: {name}', { name: p.col }))
    seen.add(p.col)
  }
  const rows: Cell[][] = r.rows
    .filter((row) => row.some((v) => v !== ''))
    .map((row) => picks.map((p) => {
      const v = row[p.i] ?? ''
      return o.emptyAsNull && v === '' ? null : v
    }))
  const s = await live.metaSession(ref.db)
  const cols = picks.map((p) => p.col)
  const noTx = !features(live.mod.dialect).transactions
  return s.transaction(async (tx) => {
    let done = 0
    for (let i = 0; i < rows.length; i += IMPORT_CHUNK) {
      const chunk = rows.slice(i, i + IMPORT_CHUNK)
      try {
        await tx.insertMany(ref, cols, chunk)
      } catch (e) {
        const msg = errorMessage(e)
        // ClickHouse has no transactions, so earlier rows remain
        if (noTx) throw new Error(t('{from}~{to}번째 행을 넣다가 실패했어요. 그 앞의 {done}행은 이미 들어갔어요 (트랜잭션이 없는 DB).\n{error}', { from: done + 1, to: done + chunk.length, done, error: msg }))
        throw new Error(t('{from}~{to}번째 행을 넣다가 실패해서 하나도 넣지 않았어요.\n{error}', { from: done + 1, to: done + chunk.length, error: msg }))
      }
      done += chunk.length
    }
    return done
  })
}
