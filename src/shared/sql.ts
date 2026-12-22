// SQL text splitting: statement boundaries (;, GO, DELIMITER, blank lines), statement at cursor, dangerous statements
// Strings, comments, quoted names and $$ bodies are blanked first (mask); only the rest is scanned
import type { Dialect } from './types'
import { firstCommand, isDangerousCommand, isNosql, isReadOnlyCommand, maskNosql, splitNosql } from './nosql'

export interface Stmt {
  /** Statement start in the original text (leading whitespace trimmed) */
  from: number
  /** End before the delimiter (trailing whitespace trimmed) */
  to: number
  /** End including the delimiter (a cursor right after ; still hits this statement) */
  end: number
  text: string
}

export interface SplitOptions {
  /** Also split on blank lines (for statement at cursor); ignored inside parentheses/BEGIN blocks */
  blankLines?: boolean
  /** Split on ;. Default: off only for SQL Server (split by GO so DECLAREd variables last into the next statement) */
  semicolon?: boolean
}

const isIdent = (c: string | undefined) => !!c && /[\p{L}\p{N}_$@#]/u.test(c)
const isIdentStart = (c: string | undefined) => !!c && /[\p{L}_]/u.test(c)

const Q_CLOSE: Record<string, string> = { '[': ']', '{': '}', '<': '>', '(': ')' }

/** Same-length text with strings, comments and quoted names blanked (newlines too, so blank lines or GO lines inside don't mislead) */
export function mask(src: string, d: Dialect): string {
  if (isNosql(d)) return maskNosql(src, d)
  const out = src.split('')
  scanQuoted(src, d, (_kind, a, b) => {
    for (let k = a; k < b && k < out.length; k++) out[k] = ' '
  })
  return out.join('')
}

export type QuotedKind = 'comment' | 'string' | 'name'

/** Reports every comment, string and quoted name in order */
export function scanQuoted(src: string, d: Dialect, on: (kind: QuotedKind, from: number, to: number) => void) {
  const pgLike = d === 'postgres' || d === 'duckdb'
  let i = 0
  const n = src.length
  while (i < n) {
    const c = src[i]
    const c2 = src[i + 1]
    // Oracle q'X...X' (also N q'...'); not when preceded by an identifier character
    if ((d === 'oracle' || d === 'firebird') && (c === 'q' || c === 'Q') && c2 === "'" && !(isIdent(src[i - 1]) && !/[nN]/.test(src[i - 1] ?? '')) && i + 2 < n) {
      const open = src[i + 2]
      const close = Q_CLOSE[open] ?? open
      const end = src.indexOf(close + "'", i + 3)
      const j = end < 0 ? n : end + 2
      on('string', i, j)
      i = j
      continue
    }
    if ((c === '-' && c2 === '-') || ((d === 'mysql' || d === 'clickhouse') && c === '#')) {
      let j = i
      while (j < n && src[j] !== '\n') j++
      on('comment', i, j)
      i = j
      continue
    }
    // Block comment (nestable in PostgreSQL)
    if (c === '/' && c2 === '*') {
      let j = i + 2
      let depth = 1
      while (j < n && depth > 0) {
        if (src[j] === '*' && src[j + 1] === '/') {
          depth--
          j += 2
        } else if (d === 'postgres' && src[j] === '/' && src[j + 1] === '*') {
          depth++
          j += 2
        } else j++
      }
      on('comment', i, j)
      i = j
      continue
    }
    if (pgLike && c === '$' && !isIdent(src[i - 1])) {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(src.slice(i, i + 64))
      if (m) {
        const tag = m[0]
        const close = src.indexOf(tag, i + tag.length)
        const j = close < 0 ? n : close + tag.length
        on('string', i, j)
        i = j
        continue
      }
    }
    const closeOf: Record<string, string> = { "'": "'", '"': '"' }
    if (d === 'mysql' || d === 'clickhouse') closeOf['`'] = '`'
    if (d === 'mssql') closeOf['['] = ']'
    if (c in closeOf) {
      const close = closeOf[c]
      // Backslash escapes: MySQL strings, all ClickHouse strings and names, PostgreSQL/DuckDB E'...'
      const backslash = (d === 'mysql' && c !== '`') || d === 'clickhouse' || (pgLike && c === "'" && /[eE]/.test(src[i - 1] ?? '') && !isIdent(src[i - 2]))
      let j = i + 1
      while (j < n) {
        if (backslash && src[j] === '\\') {
          j += 2
          continue
        }
        if (src[j] === close) {
          if (src[j + 1] === close) {
            j += 2
            continue
          }
          j++
          break
        }
        j++
      }
      // MySQL reads "x" as a string (unless ANSI_QUOTES is set)
      on(c === "'" || (c === '"' && d === 'mysql') ? 'string' : 'name', i, Math.min(j, n))
      i = j
      continue
    }
    i++
  }
}

const TX_WORDS = new Set(['TRANSACTION', 'TRAN', 'WORK', 'DEFERRED', 'IMMEDIATE', 'EXCLUSIVE', 'ISOLATION', 'READ', 'DISTRIBUTED', 'FROM', 'AS', 'IS', 'AND', 'OR'])
const END_IGNORE = new Set(['IF', 'LOOP', 'WHILE', 'REPEAT'])

/** Oracle PL/SQL unit (not split at inner ;, must be sent through the final ;) */
const PLSQL_HEAD = /^\s*(?:DECLARE|BEGIN)\b|^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:(?:NON)?EDITIONABLE\s+)?(?:PROCEDURE|FUNCTION|PACKAGE|TRIGGER|TYPE\s+BODY|LIBRARY)\b/i
/** Words that open a PL/SQL header (PROCEDURE p ... IS); the next AS/IS opens the declaration part */
const PLSQL_HEADER_WORDS = new Set(['PROCEDURE', 'FUNCTION', 'PACKAGE', 'TRIGGER', 'BODY'])
/** Firebird PSQL unit (EXECUTE BLOCK, CREATE [OR ALTER]/ALTER/RECREATE PROCEDURE, FUNCTION, TRIGGER, PACKAGE [BODY]); AS after the header opens the block */
export const FB_PSQL_HEAD = /^\s*(?:EXECUTE\s+BLOCK|(?:CREATE(?:\s+OR\s+ALTER)?|ALTER|RECREATE)\s+(?:PROCEDURE|FUNCTION|TRIGGER|PACKAGE))\b/i

export function isPlsql(sql: string): boolean {
  return PLSQL_HEAD.test(mask(sql, 'oracle'))
}

function nextToken(m: string, i: number): string {
  const r = /^\s*([\p{L}_][\p{L}\p{N}_]*|[^\s])?/u.exec(m.slice(i, i + 200))
  return (r?.[1] ?? '').toUpperCase()
}

/** Split into statements; comment-only pieces are dropped */
export function splitSql(src: string, d: Dialect, opts: SplitOptions = {}): Stmt[] {
  if (isNosql(d)) return splitNosql(src, d)
  const m = mask(src, d)
  const semicolon = opts.semicolon ?? d !== 'mssql'
  const out: Stmt[] = []
  let start = 0
  let depth = 0
  let block = 0
  let delim = ';'
  // PL/SQL and PSQL state: whether this statement is a PL/SQL unit (null = not known yet), inside a header,
  // and per open block whether a declaration part is awaiting BEGIN (stacked so inner routines don't confuse the outer one)
  let plsql: boolean | null = null
  let header = false
  let awaiting: boolean[] = []

  const push = (a: number, b: number, end: number) => {
    let x = a
    let y = b
    while (x < y && /\s/.test(src[x])) x++
    while (y > x && /\s/.test(src[y - 1])) y--
    if (m.slice(x, y).trim()) out.push({ from: x, to: y, end: Math.max(end, y), text: src.slice(x, y) })
    plsql = null
    header = false
    awaiting = []
  }
  const reset = () => {
    depth = 0
    block = 0
  }

  let i = 0
  const n = src.length
  while (i < n) {
    if (i === 0 || m[i - 1] === '\n') {
      let eol = m.indexOf('\n', i)
      if (eol < 0) eol = n
      const line = m.slice(i, eol)
      const rawLine = src.slice(i, eol)
      // Firebird SET TERM: the line end may carry the old delimiter
      const term = d === 'firebird' ? /^\s*SET\s+TERM\s+(\S+)/i.exec(line) : null
      if ((d === 'mysql' && /^\s*DELIMITER\s+\S+\s*$/i.test(line)) || term) {
        push(start, i, i)
        if (term) {
          // SET TERM ^ ; or SET TERM ^; (strip the trailing old delimiter)
          const tok = rawLine.trim().split(/\s+/)[2] ?? delim
          delim = tok.length > delim.length && tok.endsWith(delim) ? tok.slice(0, -delim.length) : tok
        } else delim = rawLine.trim().split(/\s+/)[1]
        start = eol + 1
        i = eol + 1
        reset()
        continue
      }
      if ((d === 'mssql' && /^\s*GO(\s+\d+)?\s*$/i.test(line)) || (d === 'oracle' && /^\s*\/\s*$/.test(line))) {
        push(start, i, eol)
        start = eol + 1
        i = eol + 1
        reset()
        continue
      }
      if (opts.blankLines && line.trim() === '' && depth === 0 && block === 0 && m.slice(start, i).trim()) {
        push(start, i, i)
        start = i
      }
    }
    const c = m[i]
    if (semicolon && depth === 0 && block === 0 && m.startsWith(delim, i)) {
      push(start, i, i + delim.length)
      i += delim.length
      start = i
      continue
    }
    if (c === ';') header = false
    if (c === '(') depth++
    else if (c === ')') depth = Math.max(0, depth - 1)
    else if (isIdentStart(c) && !isIdent(m[i - 1])) {
      let j = i
      // Words stop at the delimiter (e.g. END$$)
      while (j < n && isIdent(m[j]) && !(delim !== ';' && m.startsWith(delim, j))) j++
      const w = m.slice(i, j).toUpperCase()
      if (d === 'oracle' && plsql === null) plsql = PLSQL_HEAD.test(m.slice(i, i + 300))
      if (d === 'firebird' && plsql === null) plsql = FB_PSQL_HEAD.test(m.slice(i, i + 300))
      if (plsql) {
        // PL/SQL: AS/IS after the header and DECLARE open a block; a following BEGIN belongs to the same block (one END closes it)
        if (PLSQL_HEADER_WORDS.has(w) || (d === 'firebird' && w === 'BLOCK')) header = true
        else if (d === 'firebird' && w === 'DECLARE') {
          // Firebird: DECLARE VARIABLE/cursor is a declaration line; DECLARE PROCEDURE/FUNCTION (inner routine) starts a header
          if (['PROCEDURE', 'FUNCTION'].includes(nextToken(m, j))) header = true
        } else if ((w === 'AS' || w === 'IS') && header && depth === 0) {
          block++
          awaiting.push(true)
          header = false
        } else if (w === 'DECLARE') {
          block++
          awaiting.push(true)
        } else if (w === 'BEGIN') {
          if (awaiting.length && awaiting[awaiting.length - 1]) awaiting[awaiting.length - 1] = false
          else {
            block++
            awaiting.push(false)
          }
        } else if (w === 'CASE') {
          block++
          awaiting.push(false)
        } else if (w === 'END') {
          // Firebird PSQL has no END IF / END LOOP (an IF or WHILE statement may directly follow END)
          if ((d === 'firebird' || !END_IGNORE.has(nextToken(m, j))) && block > 0) {
            block--
            awaiting.pop()
          }
        }
        i = j
        continue
      }
      if (w === 'CASE') block++
      else if (w === 'BEGIN') {
        const next = nextToken(m, j)
        const pgLike = d === 'postgres' || d === 'duckdb' || d === 'clickhouse'
        const isBlock = pgLike ? next === 'ATOMIC' : !(next === '' || TX_WORDS.has(next) || /^[;,)=.]$/.test(next) || (delim !== ';' && delim.startsWith(next)))
        if (isBlock) block++
      } else if (w === 'END') {
        if (!END_IGNORE.has(nextToken(m, j)) && block > 0) block--
      }
      i = j
      continue
    }
    i++
  }
  push(start, n, n)
  return out
}

/** Statement under the cursor: in a gap between statements, the one ending on the same or previous line, else the one starting on the next line */
export function statementAt(src: string, offset: number, d: Dialect): Stmt | null {
  const list = splitSql(src, d, { blankLines: true, semicolon: true })
  const inside = list.find((s) => offset >= s.from && offset <= s.end)
  if (inside) return inside
  const prev = [...list].reverse().find((s) => s.end <= offset)
  if (prev && /^[ \t]*\r?\n?[ \t]*$/.test(src.slice(prev.end, offset))) return prev
  const next = list.find((s) => s.from >= offset)
  if (next && /^[ \t]*\r?\n?[ \t]*$/.test(src.slice(offset, next.from))) return next
  return null
}

export function firstKeyword(sql: string, d: Dialect): string {
  if (isNosql(d)) return firstCommand(sql, d)
  const r = /^\s*([\p{L}_]+)/u.exec(mask(sql, d))
  return (r?.[1] ?? '').toUpperCase()
}

/** UPDATE/DELETE without WHERE (outside parentheses) */
export function isDangerous(sql: string, d: Dialect): boolean {
  if (isNosql(d)) return isDangerousCommand(sql, d)
  const kw = firstKeyword(sql, d)
  if (kw !== 'UPDATE' && kw !== 'DELETE') return false
  const m = mask(sql, d)
  let depth = 0
  let flat = ''
  for (const c of m) {
    if (c === '(') depth++
    else if (c === ')') depth = Math.max(0, depth - 1)
    else if (depth === 0) flat += c
  }
  return !/\bWHERE\b/i.test(flat)
}

const ROW_WORDS = new Set(['SELECT', 'WITH', 'SHOW', 'VALUES', 'TABLE', 'PRAGMA', 'EXPLAIN', 'DESCRIBE', 'DESC'])

/** Safe to re-run (only reads rows); used only when re-running for 'export all to CSV' */
export function isReadOnlyQuery(sql: string, d: Dialect): boolean {
  if (isNosql(d)) return isReadOnlyCommand(sql, d)
  if (!ROW_WORDS.has(firstKeyword(sql, d))) return false
  // Exclude writing forms such as WITH ... DELETE and SELECT ... INTO
  return !/\b(INSERT|UPDATE|DELETE|MERGE|INTO|CREATE|DROP|ALTER|TRUNCATE|CALL|EXEC|EXECUTE)\b/i.test(mask(sql, d))
}

const CLAUSE_END = /^(WHERE|GROUP|ORDER|HAVING|LIMIT|OFFSET|FETCH|JOIN|INNER|LEFT|RIGHT|FULL|CROSS|OUTER|NATURAL|ON|USING|UNION|INTERSECT|EXCEPT|WINDOW|FOR|SET|VALUES|RETURNING|SELECT|WITH)$/i
const OPEN_CLOSE: Record<string, string> = { '"': '"', '`': '`', '[': ']' }

/** Reads one dotted name from pos (skipping whitespace), quotes stripped; path = the parts before the last one ('' for db..table) */
function readName(src: string, masked: string, pos: number): { name: string; end: number; path: string[] } | null {
  let i = pos
  const path: string[] = []
  // Comments became whitespace in mask, and so did quoted names, so stop at an opening quote in the original text
  while (i < src.length && /\s/.test(masked[i]) && !(src[i] in OPEN_CLOSE)) i++
  let name = ''
  for (;;) {
    const c = src[i]
    if (c !== undefined && c in OPEN_CLOSE) {
      const close = src.indexOf(OPEN_CLOSE[c], i + 1)
      if (close < 0) return null
      name = src.slice(i + 1, close)
      i = close + 1
    } else {
      const m = /^[\p{L}\p{N}_$#@]+/u.exec(src.slice(i, i + 256))
      if (!m) return null
      name = m[0]
      i += m[0].length
    }
    if (src[i] !== '.') break
    path.push(name)
    i++
    if (src[i] === '.') {
      path.push('')
      i++
    }
  }
  return name ? { name, end: i, path } : null
}

export interface TableName {
  name: string
  /** Schema/DB parts written before the name, outermost first */
  path: string[]
}

/** Table names after FROM/JOIN/UPDATE/INTO/TABLE (incl. lists like FROM a x, b y) */
export function tableNames(sql: string, d: Dialect): TableName[] {
  const masked = mask(sql, d)
  const out: TableName[] = []
  const seen = new Set<string>()
  const add = (r: TableName) => {
    const id = [...r.path, r.name].join('\u0000').toLowerCase()
    if (CLAUSE_END.test(r.name) || seen.has(id)) return
    seen.add(id)
    out.push({ name: r.name, path: r.path })
  }
  for (const k of masked.matchAll(/\b(FROM|JOIN|UPDATE|INTO|TABLE)\b/gi)) {
    let i = k.index + k[0].length
    for (;;) {
      const r = readName(sql, masked, i)
      if (!r) break
      add(r)
      if (k[1].toUpperCase() !== 'FROM') break
      const rest = masked.slice(r.end, r.end + 200)
      const m = /^\s*(?:(?:AS\s+)?([\p{L}\p{N}_$]+))?\s*,/iu.exec(rest)
      if (!m || (m[1] && CLAUSE_END.test(m[1]))) break
      i = r.end + m[0].length
    }
  }
  return out
}

/** Same as tableNames with the schema stripped */
export function referencedTables(sql: string, d: Dialect): string[] {
  const seen = new Set<string>()
  return tableNames(sql, d).map((r) => r.name).filter((n) => !seen.has(n.toLowerCase()) && !!seen.add(n.toLowerCase()))
}

export interface TableRefText extends TableName {
  alias: string | null
}

/** Tables in FROM / JOIN (with comma lists after FROM) and their aliases, in order */
export function fromTables(sql: string, d: Dialect): TableRefText[] {
  const masked = mask(sql, d)
  const out: TableRefText[] = []
  for (const k of masked.matchAll(/\b(FROM|JOIN)\b/gi)) {
    let i = k.index + k[0].length
    for (;;) {
      const r = readName(sql, masked, i)
      if (!r || CLAUSE_END.test(r.name)) break
      const rest = masked.slice(r.end, r.end + 200)
      const a = /^\s+(?:AS\s+)?([\p{L}_][\p{L}\p{N}_$]*)/iu.exec(rest)
      const alias = a && !CLAUSE_END.test(a[1]) && !/^(AS|TABLESAMPLE|PARTITION|NOLOCK)$/i.test(a[1]) ? a[1] : null
      out.push({ name: r.name, path: r.path, alias })
      if (k[1].toUpperCase() !== 'FROM') break
      const after = r.end + (alias && a ? a[0].length : 0)
      const m = /^\s*,/.exec(masked.slice(after, after + 200))
      if (!m) break
      i = after + m[0].length
    }
  }
  return out
}

/** Table names after REFERENCES in DDL (so dumps create parent tables first) */
export function ddlReferences(ddl: string, d: Dialect): string[] {
  const masked = mask(ddl, d)
  const out = new Set<string>()
  for (const k of masked.matchAll(/\bREFERENCES\b/gi)) {
    const r = readName(ddl, masked, k.index + k[0].length)
    if (r) out.add(r.name)
  }
  return [...out]
}

export interface QueryParam {
  name: string
  from: number
  to: number
}

/** Find query variables; skips strings/comments; PostgreSQL ::casts and := are not variables */
export function findParams(src: string, d: Dialect): QueryParam[] {
  // Redis/MongoDB commands have no query variables (don't treat MongoDB {a: b} as one)
  if (isNosql(d)) return []
  const m = mask(src, d)
  const out: QueryParam[] = []
  const re = /\$\{([A-Za-z_][\w.]*)\}|(?<![:\w$@]):([A-Za-z_]\w*)/g
  for (let x = re.exec(m); x; x = re.exec(m)) out.push({ name: x[1] ?? x[2], from: x.index, to: x.index + x[0].length })
  return out
}

/** Substitute values verbatim (values are SQL fragments: the user supplies quotes for strings) */
export function bindParams(src: string, d: Dialect, values: Record<string, string>): string {
  const list = findParams(src, d)
  let s = src
  for (let i = list.length - 1; i >= 0; i--) {
    const p = list[i]
    if (Object.prototype.hasOwnProperty.call(values, p.name)) s = s.slice(0, p.from) + values[p.name] + s.slice(p.to)
  }
  return s
}
