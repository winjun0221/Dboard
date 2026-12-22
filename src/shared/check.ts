// CHECK constraints: reading them from CREATE TABLE text, comparing conditions, following renamed columns
import { quoteIdent } from './dialect'
import { tokenize, type Tok } from './select'
import type { Dialect } from './types'

const low = (s: string) => s.toLowerCase()
const MAX_TOKENS = 200_000
/** Names compare without case even when quoted */
const CASELESS = new Set<Dialect>(['sqlite', 'mysql', 'mssql', 'duckdb'])
const KEYWORDS = new Set(['AND', 'OR', 'NOT', 'NULL', 'IS', 'IN', 'LIKE', 'BETWEEN', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'TRUE', 'FALSE', 'ANY', 'ALL', 'ARRAY'])

const punct = (x: Tok | undefined, text: string) => x?.kind === 'punct' && x.text === text

/** Index of the paren closing the one at `open` (-1 = none) */
function closing(toks: Tok[], open: number): number {
  let depth = 0
  for (let i = open; i < toks.length; i++) {
    if (punct(toks[i], '(')) depth++
    else if (punct(toks[i], ')') && --depth === 0) return i
  }
  return -1
}

/** Condition without the parentheses around all of it */
export function unwrapCheck(d: Dialect, expr: string): string {
  let s = expr.trim()
  while (s.startsWith('(')) {
    const toks = tokenize(s, d, MAX_TOKENS)
    const end = closing(toks, 0)
    if (end < 0 || end !== toks.length - 1 || toks[end].to !== s.length) break
    s = s.slice(1, -1).trim()
  }
  return s
}

/** Parentheses and quotes are closed, so the text cannot end the constraint early */
export function closedExpr(d: Dialect, expr: string): boolean {
  const s = `(${expr}\n)`
  const toks = tokenize(s, d, MAX_TOKENS)
  const end = closing(toks, 0)
  return end === toks.length - 1 && toks[end].to === s.length
}

function fold(d: Dialect, x: Tok): string {
  if (x.kind === 'string') return x.text
  if (CASELESS.has(d)) return low(x.text)
  if (x.kind !== 'word') return x.text
  return d === 'postgres' ? low(x.text) : d === 'oracle' || d === 'firebird' ? x.up : x.text
}

/** Same result = same condition, whatever the spacing, name quotes and keyword case */
export const normCheck = (d: Dialect, expr: string) => tokenize(unwrapCheck(d, expr), d, MAX_TOKENS).map((x) => fold(d, x)).join(' ')

/** Is the token at `i` a column name (not a keyword, function, type of a cast or qualifier)? */
function columnAt(d: Dialect, toks: Tok[], i: number): boolean {
  const x = toks[i]
  if (x.kind !== 'name' && x.kind !== 'word') return false
  if (x.kind === 'word' && KEYWORDS.has(x.up)) return false
  if (punct(toks[i + 1], '(') || punct(toks[i + 1], '.')) return false
  return !(d === 'postgres' || d === 'duckdb') || !punct(toks[i - 1], ':')
}

const nameKey = (d: Dialect, name: string) => (CASELESS.has(d) ? low(name) : name)

export function checkUses(d: Dialect, expr: string, column: string): boolean {
  const toks = tokenize(expr, d, MAX_TOKENS)
  return toks.some((x, i) => columnAt(d, toks, i) && fold(d, x) === nameKey(d, column))
}

/** Condition after columns are renamed (old name → new name, all at once) */
export function renameInCheck(d: Dialect, expr: string, names: Map<string, string>): string {
  const to = new Map([...names].filter(([a, b]) => a !== b).map(([a, b]) => [nameKey(d, a), b]))
  if (!to.size) return expr
  const toks = tokenize(expr, d, MAX_TOKENS)
  let out = ''
  let at = 0
  toks.forEach((x, i) => {
    const name = columnAt(d, toks, i) ? to.get(fold(d, x)) : undefined
    if (name === undefined) return
    out += expr.slice(at, x.from) + quoteIdent(d, name)
    at = x.to
  })
  return out + expr.slice(at)
}

export interface ParsedCheck {
  /** '' = unnamed */
  name: string
  expr: string
  /** Column whose definition holds it (null = written for the table) */
  column: string | null
  /** MySQL: NOT ENFORCED */
  extra: string
}

/** CHECK constraints in a CREATE TABLE statement */
export function parseChecks(d: Dialect, sql: string): ParsedCheck[] {
  const toks = tokenize(sql, d, MAX_TOKENS)
  const out: ParsedCheck[] = []
  const open = toks.findIndex((x) => punct(x, '('))
  const end = open < 0 ? -1 : closing(toks, open)
  let start = open + 1
  for (let i = open + 1; i < end; i++) {
    if (punct(toks[i], '(')) {
      i = closing(toks, i)
      continue
    }
    if (punct(toks[i], ',')) {
      start = i + 1
      continue
    }
    if (toks[i].up !== 'CHECK') continue
    let last = -1
    if (d === 'clickhouse') {
      // No parentheses needed there: the condition runs to the next comma
      last = i
      while (last + 1 < end && !punct(toks[last + 1], ',')) last = punct(toks[last + 1], '(') ? closing(toks, last + 1) : last + 1
    } else if (punct(toks[i + 1], '(')) last = closing(toks, i + 1)
    if (last <= i) continue
    const named = toks[i - 2]?.up === 'CONSTRAINT' && i - 2 >= start
    out.push({
      name: named ? toks[i - 1].text : '',
      expr: unwrapCheck(d, sql.slice(toks[i + 1].from, toks[last].to)),
      column: toks[start].kind === 'name' ? toks[start].text : null,
      extra: d === 'mysql' && /^\s*\/\*!80016 NOT ENFORCED \*\//.test(sql.slice(toks[last].to, toks[last].to + 60)) ? 'NOT ENFORCED' : '',
    })
    i = last
  }
  return out
}
