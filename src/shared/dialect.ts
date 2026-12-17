// Per-dialect SQL fragments: identifier quoting, qualified names, literals, placeholders, paging
import { features } from './features'
import { isBin, type Cell, type Dialect, type SortKey, type TableRef } from './types'

/** Doubles embedded quotes (ClickHouse escapes with a backslash) so the SQL cannot break */
export function quoteIdent(d: Dialect, name: string): string {
  if (d === 'mysql') return '`' + name.replace(/`/g, '``') + '`'
  if (d === 'clickhouse') return '`' + name.replace(/\\/g, '\\\\').replace(/`/g, '\\`') + '`'
  if (d === 'mssql') return '[' + name.replace(/]/g, ']]') + ']'
  return '"' + name.replace(/"/g, '""') + '"'
}

/**
 * Qualified table name: SQLite "main"."t"; MySQL/ClickHouse `db`.`t`; PostgreSQL/Oracle "schema"."t" (connection is already in that DB)
 * SQL Server [db].[schema].[t]; DuckDB "db"."schema"."t"
 */
export function qualify(d: Dialect, ref: TableRef): string {
  const q = (n: string) => quoteIdent(d, n)
  if (d === 'sqlite' || d === 'mysql' || d === 'clickhouse') return ref.db ? `${q(ref.db)}.${q(ref.table)}` : q(ref.table)
  // Firebird: one DB per connection, no DB prefix
  if (d === 'firebird') return q(ref.table)
  if (d === 'postgres' || d === 'oracle') return ref.schema ? `${q(ref.schema)}.${q(ref.table)}` : q(ref.table)
  if (d === 'duckdb') return [ref.db, ref.db || ref.schema ? ref.schema || 'main' : '', ref.table].filter(Boolean).map(q).join('.')
  return [ref.db, ref.schema || 'dbo', ref.table].filter((x, i) => x || i > 0).map(q).join('.')
}

/** Execution placeholder (n starts at 1); for ClickHouse the driver inlines values into ? */
export function placeholder(d: Dialect, n: number): string {
  if (d === 'postgres' || d === 'duckdb') return '$' + n
  if (d === 'mssql') return '@p' + n
  if (d === 'oracle') return ':' + n
  return '?'
}

/** Literal for preview; real execution sends placeholders + values (the ClickHouse driver inlines through this function) */
export function literal(d: Dialect, v: Cell): string {
  if (v === null) return 'NULL'
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : `'${String(v)}'`
  if (typeof v === 'boolean') return d === 'postgres' || d === 'duckdb' || d === 'clickhouse' || d === 'firebird' ? (v ? 'TRUE' : 'FALSE') : v ? '1' : '0'
  if (isBin(v)) {
    if (d === 'postgres') return `'\\x${v.bin}'::bytea`
    if (d === 'mssql') return '0x' + v.bin
    if (d === 'oracle') return `HEXTORAW('${v.bin}')`
    if (d === 'duckdb') return `from_hex('${v.bin}')`
    if (d === 'clickhouse') return `unhex('${v.bin}')`
    return `X'${v.bin}'`
  }
  let s = v.replace(/'/g, "''")
  if (d === 'mysql' || d === 'clickhouse') s = s.replace(/\\/g, '\\\\')
  return d === 'mssql' ? `N'${s}'` : `'${s}'`
}

export function orderBy(d: Dialect, order: SortKey[]): string {
  return order.map((o) => quoteIdent(d, o.column) + (o.desc ? ' DESC' : '')).join(', ')
}

/** WHERE clause, wrapped on its own lines so a trailing -- comment in the user's filter cannot swallow the rest */
export function whereClause(filter: string): string {
  const f = filter.trim().replace(/;+\s*$/, '')
  return f ? ` WHERE (\n${f}\n)` : ''
}

/** Row-number column name for keyless tables (stripped from results) */
export const ROWID_ALIAS = '__dboard_rowid'

/** One page of table data; fetches limit+1 rows to know whether a next page exists */
export function selectPage(d: Dialect, ref: TableRef, q: { filter: string; order: SortKey[]; offset: number; limit: number }, withRowid: boolean): string {
  const rowid = features(d).rowid
  const alias = quoteIdent(d, ROWID_ALIAS)
  // Oracle needs a table alias to put other columns before *
  const cols = !withRowid || !rowid ? '*' : d === 'oracle' ? `ROWIDTOCHAR(t.ROWID) AS ${alias}, t.*` : `${rowid} AS ${alias}, *`
  const base = `SELECT ${cols} FROM ${qualify(d, ref)}${withRowid && d === 'oracle' ? ' t' : ''}${whereClause(q.filter)}`
  const ob = orderBy(d, q.order)
  if (d === 'mssql') {
    return `${base} ORDER BY ${ob || '(SELECT NULL)'} OFFSET ${q.offset} ROWS FETCH NEXT ${q.limit + 1} ROWS ONLY`
  }
  if (d === 'oracle' || d === 'firebird') return `${base}${ob ? ' ORDER BY ' + ob : ''} OFFSET ${q.offset} ROWS FETCH NEXT ${q.limit + 1} ROWS ONLY`
  return `${base}${ob ? ' ORDER BY ' + ob : ''} LIMIT ${q.limit + 1}${q.offset ? ' OFFSET ' + q.offset : ''}`
}

export function selectAll(d: Dialect, ref: TableRef, filter: string, order: SortKey[]): string {
  const ob = orderBy(d, order)
  return `SELECT * FROM ${qualify(d, ref)}${whereClause(filter)}${ob ? ' ORDER BY ' + ob : ''}`
}

export function selectTop(d: Dialect, name: string, n: number): string {
  if (d === 'mssql') return `SELECT TOP ${n} * FROM ${name}`
  if (d === 'oracle' || d === 'firebird') return `SELECT * FROM ${name} FETCH FIRST ${n} ROWS ONLY`
  return `SELECT * FROM ${name} LIMIT ${n}`
}

export function countSql(d: Dialect, ref: TableRef, filter: string): string {
  return `SELECT COUNT(*) FROM ${qualify(d, ref)}${whereClause(filter)}`
}

/** Begin-transaction statement; Oracle starts implicitly at the first statement, ClickHouse has no transactions ('') */
export function beginSql(d: Dialect): string {
  if (d === 'mssql') return 'BEGIN TRANSACTION'
  if (d === 'mysql') return 'START TRANSACTION'
  // Firebird: the driver opens the transaction (no BEGIN statement)
  if (d === 'oracle' || d === 'clickhouse' || d === 'firebird') return ''
  return 'BEGIN'
}

/** Max placeholders per statement (SQL Server allows 2100) */
export function maxParams(d: Dialect): number {
  if (d === 'mssql') return 2000
  if (d === 'sqlite' || d === 'oracle') return 30000
  if (d === 'clickhouse') return 20000
  if (d === 'firebird') return 1000
  return 60000
}

/** Case-insensitive match on a text column for global search (p is the '%text%' placeholder; %, _ and \ are escaped with \) */
export function likeCond(d: Dialect, col: string, p: string): string {
  if (d === 'postgres') return `${col}::text ILIKE ${p}`
  if (d === 'duckdb') return `CAST(${col} AS VARCHAR) ILIKE ${p} ESCAPE '\\'`
  if (d === 'clickhouse') return `toString(${col}) ILIKE ${p}`
  if (d === 'oracle' || d === 'firebird') return `UPPER(${col}) LIKE UPPER(${p}) ESCAPE '\\'`
  if (d === 'mysql') return `${col} LIKE ${p}`
  return `${col} LIKE ${p} ESCAPE '\\'`
}

export function displayName(ref: TableRef): string {
  return ref.schema ? `${ref.schema}.${ref.table}` : ref.table
}

/** Firebird: restart IDENTITY after the current max (after data transfer or dump import); table/column names must already be quoted */
export function firebirdRestartIdentity(table: string, column: string): string {
  const stmt = `ALTER TABLE ${table} ALTER COLUMN ${column} RESTART WITH `
  return `EXECUTE BLOCK AS DECLARE m BIGINT; BEGIN SELECT COALESCE(MAX(${column}), 0) FROM ${table} INTO :m; EXECUTE STATEMENT '${stmt.replace(/'/g, "''")}' || (m + 1); END`
}
