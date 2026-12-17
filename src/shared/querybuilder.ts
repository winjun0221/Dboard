// Visual query builder: model to SELECT (aliased tables, columns with aggregates/sort, joins, filters, DISTINCT, row limit)
import { literal, qualify, quoteIdent } from './dialect'
import type { Cell, Dialect, TableRef } from './types'

export type QbAgg = '' | 'COUNT' | 'SUM' | 'AVG' | 'MIN' | 'MAX'
export type QbJoinType = 'INNER' | 'LEFT' | 'RIGHT' | 'FULL'
export type QbOp = '=' | '<>' | '<' | '<=' | '>' | '>=' | 'LIKE' | 'NOT LIKE' | 'IN' | 'IS NULL' | 'IS NOT NULL'
export const QB_OPS: readonly QbOp[] = ['=', '<>', '<', '<=', '>', '>=', 'LIKE', 'NOT LIKE', 'IN', 'IS NULL', 'IS NOT NULL']
export const QB_AGGS: readonly QbAgg[] = ['', 'COUNT', 'SUM', 'AVG', 'MIN', 'MAX']

export interface QbTable {
  alias: string
  ref: TableRef
  x: number
  y: number
}

export interface QbColumn {
  alias: string
  /** '*' means all columns of the table */
  column: string
  agg: QbAgg
  /** Result column name ('' = unchanged) */
  as: string
  sort: '' | 'ASC' | 'DESC'
}

export interface QbJoin {
  type: QbJoinType
  left: string
  leftCol: string
  right: string
  rightCol: string
}

export interface QbFilter {
  alias: string
  column: string
  op: QbOp
  /** IN values are comma-separated; :name is passed through as a query variable */
  value: string
}

export interface QbModel {
  tables: QbTable[]
  columns: QbColumn[]
  joins: QbJoin[]
  filters: QbFilter[]
  distinct: boolean
  /** 0 = no limit */
  limit: number
}

export const emptyModel = (): QbModel => ({ tables: [], columns: [], joins: [], filters: [], distinct: false, limit: 0 })

/** New alias: initials of the table name words, plus a number if needed (a, o, oi, o2) */
export function newAlias(m: QbModel, table: string): string {
  const words = table.replace(/[^A-Za-z0-9_가-힣]/g, '_').split(/_+/).filter(Boolean) // i18n-ignore
  const base = (words.map((w) => w[0]).join('') || 't').toLowerCase()
  const used = new Set(m.tables.map((t) => t.alias))
  if (!used.has(base)) return base
  for (let i = 2; ; i++) if (!used.has(base + i)) return base + i
}

/** Value text to SQL: numbers and :name query variables pass through, anything else becomes a string */
function valueSql(d: Dialect, v: string): string {
  const s = v.trim()
  if (/^-?\d+(\.\d+)?$/.test(s)) return s
  if (/^:[A-Za-z_]\w*$/.test(s) || /^\$\{\w+\}$/.test(s)) return s
  if (/^(NULL|TRUE|FALSE)$/i.test(s)) return s.toUpperCase()
  return literal(d, s.replace(/^'(.*)'$/s, '$1') as Cell)
}

export function buildQuery(d: Dialect, m: QbModel): string {
  if (!m.tables.length) return ''
  const q = (n: string) => quoteIdent(d, n)
  const col = (alias: string, c: string) => (c === '*' ? `${q(alias)}.*` : `${q(alias)}.${q(c)}`)
  const as = d === 'oracle' ? ' ' : ' AS '
  const sel = m.columns.length ? m.columns : m.tables.map((t) => ({ alias: t.alias, column: '*', agg: '' as QbAgg, as: '', sort: '' as const }))
  const grouped = sel.some((c) => c.agg)
  const exprOf = (c: QbColumn) => (c.agg ? `${c.agg}(${c.agg === 'COUNT' && c.column === '*' ? '*' : col(c.alias, c.column)})` : col(c.alias, c.column))
  const items = sel.map((c) => exprOf(c) + (c.as ? as + q(c.as) : ''))
  const top = d === 'mssql' && m.limit > 0 ? `TOP (${m.limit}) ` : ''
  const lines = [`SELECT ${m.distinct ? 'DISTINCT ' : ''}${top}${items.join(',\n       ')}`]

  // No AS before table aliases (Oracle rejects it); unconnected tables use CROSS JOIN
  const tableSql = (t: QbTable) => `${qualify(d, t.ref)} ${q(t.alias)}`
  const placed = new Set<string>([m.tables[0].alias])
  lines.push(`FROM ${tableSql(m.tables[0])}`)
  const rest = m.tables.slice(1)
  let guard = 0
  while (rest.length && guard++ < 1000) {
    const i = rest.findIndex((t) => m.joins.some((j) => (j.right === t.alias && placed.has(j.left)) || (j.left === t.alias && placed.has(j.right))))
    if (i < 0) {
      const t = rest.shift()!
      lines.push(`CROSS JOIN ${tableSql(t)}`)
      placed.add(t.alias)
      continue
    }
    const [t] = rest.splice(i, 1)
    const conds = m.joins.filter((j) => (j.right === t.alias && placed.has(j.left)) || (j.left === t.alias && placed.has(j.right)))
    // Join type as seen from the new table (the one already placed is on the left)
    const j0 = conds[0]
    const type = j0.right === t.alias ? j0.type : j0.type === 'LEFT' ? 'RIGHT' : j0.type === 'RIGHT' ? 'LEFT' : j0.type
    lines.push(`${type === 'INNER' ? 'JOIN' : type + ' JOIN'} ${tableSql(t)} ON ${conds.map((j) => `${col(j.left, j.leftCol)} = ${col(j.right, j.rightCol)}`).join(' AND ')}`)
    placed.add(t.alias)
  }

  const where = m.filters.filter((f) => f.column).map((f) => {
    const c = col(f.alias, f.column)
    if (f.op === 'IS NULL' || f.op === 'IS NOT NULL') return `${c} ${f.op}`
    if (f.op === 'IN') return `${c} IN (${f.value.split(',').map((x) => x.trim()).filter(Boolean).map((x) => valueSql(d, x)).join(', ') || 'NULL'})`
    return `${c} ${f.op} ${valueSql(d, f.value)}`
  })
  if (where.length) lines.push(`WHERE ${where.join('\n  AND ')}`)
  if (grouped) {
    const keys = sel.filter((c) => !c.agg && c.column !== '*').map((c) => col(c.alias, c.column))
    if (keys.length) lines.push(`GROUP BY ${keys.join(', ')}`)
  }
  const order = sel.filter((c) => c.sort).map((c) => `${c.agg ? exprOf(c) : col(c.alias, c.column)} ${c.sort}`)
  if (order.length) lines.push(`ORDER BY ${order.join(', ')}`)
  if (m.limit > 0 && d !== 'mssql') lines.push(d === 'oracle' || d === 'firebird' ? `FETCH FIRST ${m.limit} ROWS ONLY` : `LIMIT ${m.limit}`)
  return lines.join('\n')
}
