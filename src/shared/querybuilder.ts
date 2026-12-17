// 비주얼 쿼리 빌더의 모델 → SELECT 문. 표(별칭)·고른 열(집계·별칭·정렬)·조인·조건·DISTINCT·행 수 한도.
// 화면(미리 보기)과 시험이 같이 쓴다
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
  /** 캔버스 위치 */
  x: number
  y: number
}

export interface QbColumn {
  alias: string
  /** '*'이면 그 표의 모든 열 */
  column: string
  agg: QbAgg
  /** 결과 열 이름 ('' = 그대로) */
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
  /** 값 (IN은 쉼표로 나눔, :이름은 쿼리 변수로 그대로) */
  value: string
}

export interface QbModel {
  tables: QbTable[]
  columns: QbColumn[]
  joins: QbJoin[]
  filters: QbFilter[]
  distinct: boolean
  /** 0 = 한도 없음 */
  limit: number
}

export const emptyModel = (): QbModel => ({ tables: [], columns: [], joins: [], filters: [], distinct: false, limit: 0 })

/** 새 별칭: 표 이름 첫 글자들 + 필요하면 번호 (a, o, oi, o2 …) */
export function newAlias(m: QbModel, table: string): string {
  const words = table.replace(/[^A-Za-z0-9_가-힣]/g, '_').split(/_+/).filter(Boolean) // i18n-ignore
  const base = (words.map((w) => w[0]).join('') || 't').toLowerCase()
  const used = new Set(m.tables.map((t) => t.alias))
  if (!used.has(base)) return base
  for (let i = 2; ; i++) if (!used.has(base + i)) return base + i
}

/** 값 글자 → SQL 값: 숫자는 그대로, :이름 쿼리 변수는 그대로, 나머지는 문자열 */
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

  // FROM: 첫 표부터, 조인으로 이어진 표를 차례로 붙인다 (이어지지 않은 표는 CROSS JOIN)
  // 표 별칭에는 AS를 쓰지 않는다 (Oracle은 AS를 받지 않음)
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
    // 조인 종류는 새 표 쪽에서 본 것 (왼쪽에 이미 놓인 표)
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
