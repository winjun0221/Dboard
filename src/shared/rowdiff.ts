// Result compare: match two query results by chosen key columns (or row order)
// Values compared via normAny (1.50 = 1.5, date formats); duplicate keys pair up in order of appearance
import { normAny } from './normalize'
import type { Cell, ResultColumn } from './types'

export interface RowDiff {
  kind: 'same' | 'changed' | 'left' | 'right'
  a: Cell[] | null
  b: Cell[] | null
  /** Indexes of differing columns (into columns) */
  changed: number[]
}

export interface ResultDiff {
  /** Compared columns (left names; present on both sides, case-insensitive) */
  columns: string[]
  /** Number of leading key columns (0 = match by row order) */
  keyCount: number
  rows: RowDiff[]
  counts: { same: number; changed: number; left: number; right: number }
  /** Columns present on one side only, not compared */
  onlyLeft: string[]
  onlyRight: string[]
}

interface Side {
  columns: ResultColumn[]
  rows: Cell[][]
}

export function diffResults(a: Side, b: Side, key: string[]): ResultDiff {
  const bIdx = new Map(b.columns.map((c, i) => [c.name.toLowerCase(), i]))
  const common = a.columns.map((c, i) => ({ name: c.name, ai: i, bi: bIdx.get(c.name.toLowerCase()) })).filter((x): x is { name: string; ai: number; bi: number } => x.bi !== undefined)
  const keys = key.map((k) => common.find((c) => c.name.toLowerCase() === k.toLowerCase())).filter((x): x is (typeof common)[number] => !!x)
  const rest = common.filter((c) => !keys.includes(c))
  const cols = [...keys, ...rest]
  const pick = (row: Cell[], side: 'a' | 'b') => cols.map((c) => row[side === 'a' ? c.ai : c.bi] ?? null)
  const keyOf = (r: Cell[]) => r.slice(0, keys.length).map(normAny).join('\u0001')
  const rows: RowDiff[] = []
  const counts = { same: 0, changed: 0, left: 0, right: 0 }
  const compare = (x: Cell[], y: Cell[]): RowDiff => {
    const changed = cols.map((_, i) => i).filter((i) => i >= keys.length && normAny(x[i]) !== normAny(y[i]))
    return { kind: changed.length ? 'changed' : 'same', a: x, b: y, changed }
  }
  const ra = a.rows.map((r) => pick(r, 'a'))
  const rb = b.rows.map((r) => pick(r, 'b'))
  if (!keys.length) {
    for (let i = 0; i < Math.max(ra.length, rb.length); i++) {
      const d: RowDiff = i >= ra.length ? { kind: 'right', a: null, b: rb[i], changed: [] } : i >= rb.length ? { kind: 'left', a: ra[i], b: null, changed: [] } : compare(ra[i], rb[i])
      if (d.kind === 'changed') d.changed = cols.map((_, k) => k).filter((k) => normAny(ra[i][k]) !== normAny(rb[i][k]))
      rows.push(d)
    }
  } else {
    const byKey = new Map<string, Cell[][]>()
    for (const r of rb) {
      const k = keyOf(r)
      byKey.set(k, [...(byKey.get(k) ?? []), r])
    }
    for (const r of ra) {
      const list = byKey.get(keyOf(r))
      const other = list?.shift()
      rows.push(other ? compare(r, other) : { kind: 'left', a: r, b: null, changed: [] })
    }
    for (const list of byKey.values()) for (const r of list) rows.push({ kind: 'right', a: null, b: r, changed: [] })
  }
  for (const r of rows) counts[r.kind]++
  return {
    columns: cols.map((c) => c.name),
    keyCount: keys.length,
    rows,
    counts,
    onlyLeft: a.columns.filter((c) => !bIdx.has(c.name.toLowerCase())).map((c) => c.name),
    onlyRight: b.columns.filter((c) => !a.columns.some((x) => x.name.toLowerCase() === c.name.toLowerCase())).map((c) => c.name),
  }
}

/** Good key column: first column in the left result whose values are unique (like id) */
export function guessKey(a: Side, b: Side): string[] {
  const names = new Set(b.columns.map((c) => c.name.toLowerCase()))
  for (const [i, c] of a.columns.entries()) {
    if (!names.has(c.name.toLowerCase())) continue
    const seen = new Set(a.rows.map((r) => normAny(r[i] ?? null)))
    if (seen.size === a.rows.length && !a.rows.some((r) => r[i] === null)) return [c.name]
  }
  return []
}
