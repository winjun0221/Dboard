// 결과 비교: 쿼리 결과 두 개를 고른 키 열(없으면 행 순서)로 맞대어 같음·다름·왼쪽에만·오른쪽에만을 찾는다.
// 값은 모양을 맞춰 비교한다(normAny: 1.50 = 1.5, 날짜 표기). 같은 키가 여러 번이면 나온 순서로 짝짓는다
import { normAny } from './normalize'
import type { Cell, ResultColumn } from './types'

export interface RowDiff {
  kind: 'same' | 'changed' | 'left' | 'right'
  a: Cell[] | null
  b: Cell[] | null
  /** 다른 열 번호 (columns 기준) */
  changed: number[]
}

export interface ResultDiff {
  /** 비교한 열 (왼쪽 이름, 대소문자 무시로 양쪽에 있는 것) */
  columns: string[]
  /** 앞의 몇 개가 키 (0 = 행 순서로) */
  keyCount: number
  rows: RowDiff[]
  counts: { same: number; changed: number; left: number; right: number }
  /** 한쪽에만 있어 비교하지 않은 열 */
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
    // 행 순서로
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

/** 키로 쓰기 좋은 열: 왼쪽 결과에서 값이 겹치지 않는 첫 열 (id 같은) */
export function guessKey(a: Side, b: Side): string[] {
  const names = new Set(b.columns.map((c) => c.name.toLowerCase()))
  for (const [i, c] of a.columns.entries()) {
    if (!names.has(c.name.toLowerCase())) continue
    const seen = new Set(a.rows.map((r) => normAny(r[i] ?? null)))
    if (seen.size === a.rows.length && !a.rows.some((r) => r[i] === null)) return [c.name]
  }
  return []
}
