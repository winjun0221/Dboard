// Value normalization so equivalent DB notations compare equal (1.50 vs 1.5, date T/fraction/timezone, true vs 1)
// Shared by data compare (main) and result compare (UI)
import { isBin, type Cell } from './types'

export type Norm = (v: Cell) => string

export function normalizer(kinds: string[]): Norm {
  const k = new Set(kinds)
  if ([...k].some((x) => ['tinyint', 'smallint', 'int', 'bigint', 'decimal', 'real', 'double'].includes(x))) return normNumber
  if (k.has('bool')) return (v) => (v === null ? '\u0000' : v === true || v === 1 || /^(1|t|true|y|yes)$/i.test(String(v)) ? '1' : v === false || v === 0 || /^(0|f|false|n|no)$/i.test(String(v)) ? '0' : String(v))
  if ([...k].some((x) => ['date', 'time', 'datetime', 'tz'].includes(x))) return normDate
  if (k.has('char')) return (v) => (v === null ? '\u0000' : isBin(v) ? 'x' + v.bin.toLowerCase() : String(v).replace(/ +$/, ''))
  return normPlain
}

export const normPlain: Norm = (v) => (v === null ? '\u0000' : isBin(v) ? 'x' + v.bin.toLowerCase() : typeof v === 'boolean' ? (v ? '1' : '0') : String(v))

export function normNumber(v: Cell): string {
  if (v === null) return '\u0000'
  if (typeof v === 'boolean') return v ? '1' : '0'
  if (typeof v === 'number') return Number.isFinite(v) ? normNumber(String(v)) : String(v)
  if (isBin(v)) return 'x' + v.bin.toLowerCase()
  const s = v.trim()
  const m = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(s)
  if (!m) {
    const n = Number(s)
    return Number.isFinite(n) && /^[+-]?(\d+\.?\d*|\.\d+)e[+-]?\d+$/i.test(s) ? normNumber(String(n)) : s
  }
  const int = m[2].replace(/^0+(?=\d)/, '') || '0'
  const frac = (m[3] ?? '').replace(/0+$/, '')
  const body = frac ? `${int}.${frac}` : int
  return body === '0' ? '0' : (m[1] === '-' ? '-' : '') + body
}

export function normDate(v: Cell): string {
  if (v === null) return '\u0000'
  if (typeof v !== 'string') return normPlain(v)
  let s = v.trim().replace(/^(\d{4}-\d\d-\d\d)T/, '$1 ')
  // Timezone, only right after a time: Z -> +00:00, +0900 / +09 -> +09:00
  s = s.replace(/(\d\d:\d\d(?::\d\d(?:\.\d+)?)?) ?(?:Z|([+-]\d\d):?(\d\d)?)$/, (_m, time: string, h?: string, mm?: string) => `${time} ${h ? `${h}:${mm ?? '00'}` : '+00:00'}`)
  // Trailing zeros of fractional seconds: 10:00:00.120 -> 10:00:00.12, .000 dropped
  s = s.replace(/(:\d\d)\.(\d*?)0*(?=$| )/, (_m, a: string, f: string) => (f ? `${a}.${f}` : a))
  // Date-only vs datetime columns (Oracle DATE etc.)
  return s.replace(/ 00:00:00$/, '')
}

/** For unknown column kinds (query results): infer number/date/text from the value shape */
export function normAny(v: Cell): string {
  if (v === null) return '\u0000'
  if (typeof v === 'number' || typeof v === 'boolean') return normNumber(v)
  if (isBin(v)) return 'x' + v.bin.toLowerCase()
  const s = v.trim()
  if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(s)) return normNumber(s)
  if (/^\d{4}-\d\d-\d\d([T ]\d\d:\d\d)?/.test(s)) return normDate(s)
  return v
}
