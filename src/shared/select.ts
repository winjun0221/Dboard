// Light SELECT reader (no full grammar): select list, FROM items, WITH. Unknown shapes come out as 'expr' or not plain
import { scanQuoted } from './sql'
import type { Dialect } from './types'

export interface Tok {
  kind: 'word' | 'name' | 'string' | 'num' | 'punct'
  /** Unquoted for 'name' */
  text: string
  /** Upper case for words, else '' */
  up: string
  from: number
  to: number
}

const MAX_TOKENS = 20_000

export function tokenize(sql: string, d: Dialect, max = MAX_TOKENS): Tok[] {
  const out: Tok[] = []
  const add = (kind: Tok['kind'], text: string, from: number, to: number) => out.push({ kind, text, up: kind === 'word' ? text.toUpperCase() : '', from, to })
  const plain = (a: number, b: number) => {
    let i = a
    while (i < b && out.length < max) {
      const c = sql[i]
      if (/\s/.test(c)) {
        i++
        continue
      }
      // SQLite also accepts [x] and `x`
      if (d === 'sqlite' && (c === '[' || c === '`')) {
        const end = sql.indexOf(c === '[' ? ']' : '`', i + 1)
        if (end > 0 && end < b) {
          add('name', sql.slice(i + 1, end), i, end + 1)
          i = end + 1
          continue
        }
      }
      const rest = sql.slice(i, Math.min(b, i + 300))
      const w = (d === 'mssql' ? /^[\p{L}_#@][\p{L}\p{N}_$#@]*/u : /^[\p{L}_][\p{L}\p{N}_$#]*/u).exec(rest)
      const n = w ? null : /^\d[\w.]*/.exec(rest)
      const len = (w ?? n)?.[0].length ?? 1
      add(w ? 'word' : n ? 'num' : 'punct', sql.slice(i, i + len), i, i + len)
      i += len
    }
  }
  let at = 0
  scanQuoted(sql, d, (kind, a, b) => {
    plain(at, a)
    at = b
    if (kind === 'comment' || out.length >= max) return
    if (kind === 'string') add('string', sql.slice(a, b), a, b)
    else {
      const close = sql[b - 1]
      add('name', sql.slice(a + 1, b - 1).split(close + close).join(close), a, b)
    }
  })
  plain(at, sql.length)
  return out
}

export type SelectItem =
  | { kind: 'star'; path: string[] }
  | { kind: 'col'; path: string[]; name: string; quoted: boolean; alias: string | null }
  | { kind: 'expr'; alias: string | null }

export interface NamePart {
  text: string
  quoted: boolean
}

export type FromItem =
  | { kind: 'table'; parts: NamePart[]; alias: string | null }
  /** at = token index right after the opening parenthesis */
  | { kind: 'sub'; at: number; alias: string | null; columns: string[] | null }
  | { kind: 'other'; alias: string | null }

export interface Select {
  items: SelectItem[]
  from: FromItem[]
  distinct: boolean
  /** One SELECT over its FROM list with nothing that merges rows (no JOIN words, GROUP BY, HAVING, UNION, INTO, ...) */
  plain: boolean
  /** Token index after the last token of this SELECT */
  end: number
}

const STOP = new Set(['WHERE', 'GROUP', 'ORDER', 'HAVING', 'LIMIT', 'OFFSET', 'FETCH', 'UNION', 'INTERSECT', 'EXCEPT', 'MINUS', 'WINDOW', 'FOR', 'QUALIFY', 'CONNECT', 'START', 'ROWS', 'OPTION', 'PLAN', 'RETURNING', 'SETTINGS', 'FORMAT', 'PREWHERE'])
const JOINS = new Set(['JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'OUTER', 'CROSS', 'NATURAL', 'STRAIGHT_JOIN', 'APPLY', 'ASOF', 'SEMI', 'ANTI', 'ANY', 'ALL', 'GLOBAL', 'POSITIONAL', 'LATERAL'])
const SET_OPS = new Set(['UNION', 'INTERSECT', 'EXCEPT', 'MINUS'])
/** These also serve as plain column names, so they do not end a select list */
const LOOSE = new Set(['ROWS', 'PLAN', 'START', 'SETTINGS', 'FORMAT'])
/** Words after a FROM item that are not its alias */
const NOT_ALIAS = new Set([...STOP, ...JOINS, 'ON', 'USING', 'SET', 'VALUES', 'SELECT', 'WITH', 'USE', 'FORCE', 'IGNORE', 'INDEXED', 'NOT', 'TABLESAMPLE', 'SAMPLE', 'FINAL', 'PARTITION', 'PIVOT', 'UNPIVOT', 'MATCH_RECOGNIZE', 'AS'])
/** Clauses that keep one result row per table row */
const ROW_CLAUSES = new Set(['WHERE', 'ORDER', 'LIMIT', 'OFFSET', 'FETCH', 'FOR', 'ROWS', 'OPTION', 'PLAN', 'WITH', 'USE', 'FORCE', 'IGNORE', 'INDEXED', 'NOT'])
const MERGES = new Set(['GROUP', 'HAVING', 'UNION', 'INTERSECT', 'EXCEPT', 'MINUS', 'WINDOW', 'QUALIFY', 'CONNECT', 'START', 'INTO', 'PIVOT', 'UNPIVOT'])
/** Bare words that are values, not columns */
const PSEUDO = new Set(['USER', 'CURRENT_USER', 'SESSION_USER', 'SYSTEM_USER', 'CURRENT_DATE', 'CURRENT_TIME', 'CURRENT_TIMESTAMP', 'CURRENT_ROLE', 'CURRENT_CATALOG', 'CURRENT_SCHEMA', 'LOCALTIME', 'LOCALTIMESTAMP', 'SYSDATE', 'SYSTIMESTAMP', 'ROWNUM', 'ROWID', 'LEVEL', 'UID', 'NULL', 'TRUE', 'FALSE', 'DEFAULT', 'CTID', 'OID', '_ROWID_'])

const isName = (t: Tok | undefined) => t?.kind === 'word' || t?.kind === 'name'
const is = (t: Tok | undefined, p: string) => t?.kind === 'punct' && t.text === p

/** Index after the parenthesis that closes the one at `i` */
function skipParen(toks: Tok[], i: number): number {
  let depth = 0
  for (let k = i; k < toks.length; k++) {
    if (is(toks[k], '(')) depth++
    else if (is(toks[k], ')') && --depth === 0) return k + 1
  }
  return toks.length
}

function readItem(t: Tok[]): SelectItem {
  const last = t[t.length - 1]
  if (!last) return { kind: 'expr', alias: null }
  // Leading dotted name: a, t.a, t.*, s.t.a
  const path: Tok[] = []
  let i = 0
  let star = false
  while (i < t.length) {
    if (is(t[i], '*')) {
      star = true
      i++
      break
    }
    if (!isName(t[i])) break
    path.push(t[i++])
    if (!is(t[i], '.')) break
    i++
  }
  const dangling = is(t[i - 1], '.')
  if (star && i === t.length) return { kind: 'star', path: path.map((x) => x.text) }
  if (!star && !dangling && path.length) {
    const col = path[path.length - 1]
    const pseudo = path.length === 1 && col.kind === 'word' && PSEUDO.has(col.up)
    const rest = t.slice(i)
    const alias = rest.length === 2 && rest[0].up === 'AS' && (isName(rest[1]) || rest[1].kind === 'string') ? rest[1] : rest.length === 1 && isName(rest[0]) ? rest[0] : null
    if (!pseudo && (rest.length === 0 || alias)) return { kind: 'col', path: path.slice(0, -1).map((x) => x.text), name: col.text, quoted: col.kind === 'name', alias: aliasText(alias) }
  }
  // SQL Server: alias = expression
  if (isName(t[0]) && is(t[1], '=') && t.length > 2) return { kind: 'expr', alias: t[0].text }
  const prev = t[t.length - 2]
  const named = isName(last) && last.up !== 'END' && !!prev && (prev.up === 'AS' || is(prev, ')') || prev.kind === 'num' || prev.kind === 'string' || prev.kind === 'name' || prev.up === 'END' || PSEUDO.has(prev.up))
  return { kind: 'expr', alias: named ? last.text : null }
}

const aliasText = (t: Tok | null) => (!t ? null : t.kind === 'string' ? t.text.slice(1, -1) : t.text)

/** Reads the SELECT at token `at`; tolerant of unfinished text */
export function readSelect(toks: Tok[], at: number, d: Dialect): Select | null {
  if (toks[at]?.up !== 'SELECT') return null
  let i = at + 1
  let distinct = false
  for (;;) {
    const w = toks[i]?.up
    if (w === 'ALL' || (d === 'mysql' && (/^SQL_/.test(w ?? '') || w === 'STRAIGHT_JOIN' || w === 'HIGH_PRIORITY'))) i++
    else if (w === 'DISTINCT' || w === 'DISTINCTROW' || w === 'UNIQUE') {
      distinct = true
      i++
      if (toks[i]?.up === 'ON' && is(toks[i + 1], '(')) i = skipParen(toks, i + 1)
    } else if ((d === 'mssql' && w === 'TOP') || (d === 'firebird' && (w === 'FIRST' || w === 'SKIP') && (toks[i + 1]?.kind === 'num' || is(toks[i + 1], '(')))) {
      i = is(toks[i + 1], '(') ? skipParen(toks, i + 1) : i + 2
      if (toks[i]?.up === 'PERCENT') i++
      if (toks[i]?.up === 'WITH' && toks[i + 1]?.up === 'TIES') i += 2
    } else break
  }

  const items: SelectItem[] = []
  let plain = !distinct
  let cur: Tok[] = []
  let depth = 0
  const flush = () => {
    if (cur.length) items.push(readItem(cur))
    cur = []
  }
  for (; i < toks.length; i++) {
    const t = toks[i]
    if (is(t, '(')) depth++
    else if (is(t, ')')) {
      if (depth === 0) break
      depth--
    } else if (depth === 0) {
      if (is(t, ';')) break
      if (is(t, ',')) {
        flush()
        continue
      }
      // A quoted "from" is a 'name', so this is the keyword (also in unfinished text such as "SELECT o. FROM orders o")
      if (t.up === 'FROM' || t.up === 'INTO' || (STOP.has(t.up) && !LOOSE.has(t.up) && cur.length > 0 && !is(toks[i - 1], '.'))) break
    }
    cur.push(t)
  }
  flush()

  const from: FromItem[] = []
  if (toks[i]?.up === 'INTO') {
    plain = false
    while (i < toks.length && toks[i].up !== 'FROM' && !is(toks[i], ')') && !is(toks[i], ';')) i++
  }
  if (toks[i]?.up === 'FROM') {
    i++
    for (;;) {
      const r = readFromItem(toks, i)
      if (!r) break
      from.push(r.item)
      i = r.end
      // Skip ON conditions, hints etc. up to the next item
      let next = false
      let joined = false
      for (; i < toks.length; ) {
        const t = toks[i]
        if (is(t, '(')) {
          i = skipParen(toks, i)
          continue
        }
        if (is(t, ')') || is(t, ';')) break
        if (STOP.has(t.up)) break
        if (is(t, ',') || t.up === 'JOIN' || t.up === 'APPLY' || t.up === 'STRAIGHT_JOIN') {
          next = true
          joined = true
          i++
          break
        }
        if (JOINS.has(t.up)) joined = true
        else if (!ROW_CLAUSES.has(t.up) && !hinted(toks, i)) plain = false
        i++
      }
      if (joined) plain = false
      if (!next) break
    }
  }
  // Remaining clauses at this level
  for (; i < toks.length; ) {
    const t = toks[i]
    if (is(t, '(')) {
      i = skipParen(toks, i)
      continue
    }
    if (is(t, ')') || is(t, ';')) break
    if (MERGES.has(t.up)) plain = false
    if (SET_OPS.has(t.up)) break
    i++
  }
  return { items, from, distinct, plain, end: i }
}

/** Part of an index hint: USE INDEX (x), INDEXED BY x, NOT INDEXED */
function hinted(toks: Tok[], i: number): boolean {
  const back = toks.slice(Math.max(0, i - 3), i).map((t) => t.up)
  return ['INDEX', 'KEY', 'INDEXED', 'BY'].includes(toks[i].up) || (back.includes('INDEXED') && back.includes('BY'))
}

function readFromItem(toks: Tok[], at: number): { item: FromItem; end: number } | null {
  let i = at
  while (toks[i]?.up === 'LATERAL' || toks[i]?.up === 'ONLY') i++
  const t = toks[i]
  if (!t) return null
  let item: FromItem
  if (is(t, '(')) {
    const inner = toks[i + 1]?.up
    item = inner === 'SELECT' || inner === 'WITH' ? { kind: 'sub', at: i + 1, alias: null, columns: null } : { kind: 'other', alias: null }
    i = skipParen(toks, i)
  } else if (isName(t) && !NOT_ALIAS.has(t.up)) {
    const parts: NamePart[] = [{ text: t.text, quoted: t.kind === 'name' }]
    i++
    while (is(toks[i], '.')) {
      i++
      if (is(toks[i], '.')) {
        parts.push({ text: '', quoted: false })
        continue
      }
      if (!isName(toks[i])) return null
      parts.push({ text: toks[i].text, quoted: toks[i].kind === 'name' })
      i++
    }
    if (is(toks[i], '(')) {
      item = { kind: 'other', alias: null }
      i = skipParen(toks, i)
    } else item = { kind: 'table', parts, alias: null }
  } else return null
  const as = toks[i]?.up === 'AS'
  const a = toks[as ? i + 1 : i]
  if (isName(a) && !(a.kind === 'word' && NOT_ALIAS.has(a.up))) {
    item.alias = a.text
    i += as ? 2 : 1
    if (is(toks[i], '(') && item.kind !== 'table') {
      const end = skipParen(toks, i)
      if (item.kind === 'sub') item.columns = toks.slice(i + 1, end).filter(isName).map((x) => x.text)
      i = end
    }
  }
  return { item, end: i }
}

export interface Derived {
  /** CTE name or subquery alias */
  name: string
  columns: string[]
  cte: boolean
}

/**
 * Columns of WITH queries and of subqueries in FROM.
 * lookup: columns of a real table (path = schema/DB parts), undefined if unknown
 */
export function derivedTables(sql: string, d: Dialect, lookup: (name: string, path: string[]) => string[] | undefined): Derived[] {
  const toks = tokenize(sql, d)
  const ctes = new Map<string, string[]>()
  const out: Derived[] = []

  const columnsOf = (at: number, depth: number): string[] => {
    let i = at
    // Nested WITH: its definitions were already collected (in order); jump to the main SELECT
    if (toks[i]?.up === 'WITH') {
      i++
      while (i < toks.length && toks[i].up !== 'SELECT') i = is(toks[i], '(') ? skipParen(toks, i) : i + 1
    }
    const sel = depth > 20 ? null : readSelect(toks, i, d)
    if (!sel) return []
    const ofItem = (f: FromItem): string[] => {
      if (f.kind === 'sub') return f.columns?.length ? f.columns : columnsOf(f.at, depth + 1)
      if (f.kind !== 'table') return []
      const name = f.parts[f.parts.length - 1].text
      return (f.parts.length === 1 ? ctes.get(name.toLowerCase()) : undefined) ?? lookup(name, f.parts.slice(0, -1).map((p) => p.text)) ?? []
    }
    const cols: string[] = []
    for (const it of sel.items) {
      if (it.kind === 'expr') {
        if (it.alias) cols.push(it.alias)
      } else if (it.kind === 'col') cols.push(it.alias ?? it.name)
      else {
        const q = it.path[it.path.length - 1]?.toLowerCase()
        for (const f of sel.from) {
          const table = f.kind === 'table' ? f.parts[f.parts.length - 1].text : null
          if (!q || (f.alias ?? table)?.toLowerCase() === q) cols.push(...ofItem(f))
        }
      }
    }
    return [...new Set(cols)]
  }

  for (let i = 0; i < toks.length; i++) {
    if (toks[i].up === 'WITH' && !is(toks[i + 1], '(')) {
      let k = i + 1
      if (toks[k]?.up === 'RECURSIVE') k++
      while (isName(toks[k])) {
        const name = toks[k].text
        k++
        let names: string[] | null = null
        if (is(toks[k], '(')) {
          const end = skipParen(toks, k)
          names = toks.slice(k + 1, end).filter(isName).map((x) => x.text)
          k = end
        }
        if (toks[k]?.up !== 'AS') break
        k++
        while (toks[k]?.up === 'NOT' || toks[k]?.up === 'MATERIALIZED') k++
        if (!is(toks[k], '(')) break
        const columns = names?.length ? names : columnsOf(k + 1, 0)
        ctes.set(name.toLowerCase(), columns)
        out.push({ name, columns, cte: true })
        k = skipParen(toks, k)
        if (!is(toks[k], ',')) break
        k++
      }
    } else if (toks[i].up === 'SELECT') {
      for (const f of readSelect(toks, i, d)?.from ?? []) {
        if (f.kind === 'sub' && f.alias) out.push({ name: f.alias, columns: f.columns?.length ? f.columns : columnsOf(f.at, 0), cte: false })
      }
    }
  }
  return out
}

export interface EditableSelect {
  /** Table as written, outermost part first */
  parts: NamePart[]
  items: SelectItem[]
}

/** A SELECT whose result rows are rows of one table (its columns can be edited in the result), else null */
export function editableSelect(sql: string, d: Dialect): EditableSelect | null {
  const toks = tokenize(sql, d)
  if (toks.length >= MAX_TOKENS) return null
  const sel = readSelect(toks, 0, d)
  if (!sel || !sel.plain || sel.from.length !== 1) return null
  // Nothing may follow (SQL Server batches can hold several statements without ;)
  let end = sel.end
  while (is(toks[end], ';')) end++
  if (end < toks.length) return null
  let depth = 0
  for (let i = 1; i < toks.length; i++) {
    if (is(toks[i], '(')) depth++
    else if (is(toks[i], ')')) depth--
    else if (depth === 0 && !is(toks[i - 1], '.') && /^(SELECT|INSERT|UPDATE|DELETE|MERGE|EXEC|EXECUTE|USE|DECLARE|BEGIN|CREATE|ALTER|DROP|TRUNCATE)$/.test(toks[i].up) && !rowLock(toks, i)) return null
  }
  const f = sel.from[0]
  if (f.kind !== 'table') return null
  const names = [f.alias, f.alias ? null : f.parts[f.parts.length - 1].text].filter((x): x is string => !!x).map((x) => x.toLowerCase())
  // A qualifier other than this table (typo or a struct field) is not a column of it
  const items = sel.items.map((it): SelectItem => (it.kind !== 'expr' && it.path.length && !names.includes(it.path[it.path.length - 1].toLowerCase()) ? { kind: 'expr', alias: null } : it))
  return { parts: f.parts, items }
}

/** FOR UPDATE, and MySQL's USE INDEX */
function rowLock(toks: Tok[], i: number): boolean {
  return (toks[i].up === 'UPDATE' && ['FOR', 'KEY'].includes(toks[i - 1]?.up)) || (toks[i].up === 'USE' && ['INDEX', 'KEY'].includes(toks[i + 1]?.up))
}

/**
 * Result column → table column (null = expression). null if the text and the result do not line up,
 * which means this reader misunderstood the statement
 */
export function mapColumns(items: SelectItem[], tableColumns: string[], resultColumns: string[]): (string | null)[] | null {
  const find = (name: string) => tableColumns.find((c) => c === name) ?? tableColumns.find((c) => c.toLowerCase() === name.toLowerCase()) ?? null
  const out: (string | null)[] = []
  const labels: (string | null)[] = []
  for (const it of items) {
    if (it.kind === 'star') {
      out.push(...tableColumns)
      labels.push(...tableColumns)
    } else if (it.kind === 'col') {
      out.push(find(it.name))
      labels.push(it.alias ?? it.name)
    } else {
      out.push(null)
      labels.push(null)
    }
  }
  if (out.length !== resultColumns.length) return null
  return labels.every((l, i) => l === null || l.toLowerCase() === resultColumns[i].toLowerCase()) ? out : null
}
