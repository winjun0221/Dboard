// Pre-run SQL check (while typing, no server): underlines unknown tables/columns using explorer info
// Strings and comments are masked; unknown cases (other-schema names, functions, system/temp tables) are left alone
import { isNosql } from './nosql'
import { t } from './i18n'
import { mask, splitSql } from './sql'
import type { Dialect } from './types'

export interface LintIssue {
  from: number
  to: number
  message: string
  severity: 'warning' | 'error'
}

interface Tok {
  text: string
  from: number
  to: number
  /** Name with quotes stripped; '' if not a word */
  name: string
  quoted: boolean
}

const IDENT = /"(?:[^"]|"")+"|`(?:[^`]|``)+`|\[[^\]]+\]|[\p{L}_#@$][\p{L}\p{N}_$#@]*|\d+(?:\.\d+)?|::|<=|>=|<>|!=|\S/gu

function tokens(masked: string, base: number): Tok[] {
  const out: Tok[] = []
  for (const m of masked.matchAll(IDENT)) {
    const s = m[0]
    const quoted = /^["`[]/.test(s)
    const name = quoted ? s.slice(1, -1).replace(/""/g, '"').replace(/``/g, '`') : /^[\p{L}_#@$]/u.test(s) ? s : ''
    out.push({ text: s, from: base + m.index!, to: base + m.index! + s.length, name, quoted })
  }
  return out
}

/** Words that can follow a table name (not aliases) */
const STOP = new Set(['WHERE', 'ON', 'USING', 'JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS', 'OUTER', 'NATURAL', 'GROUP', 'ORDER', 'HAVING', 'LIMIT', 'OFFSET', 'FETCH', 'UNION', 'EXCEPT', 'INTERSECT', 'MINUS', 'SET', 'VALUES', 'SELECT', 'WINDOW', 'FOR', 'WITH', 'AS', 'TABLESAMPLE', 'PIVOT', 'UNPIVOT', 'LATERAL', 'APPLY', 'RETURNING', 'QUALIFY', 'DEFAULT', 'OUTPUT', 'PARTITION', 'SAMPLE', 'FINAL', 'PREWHERE', 'FORMAT', 'SETTINGS', 'CONNECT', 'START', 'MODEL', 'NOLOCK', 'GO'])
/** System and pseudo tables (not checked) */
const SYSTEM = /^(dual|sysdate|information_schema|pg_|sqlite_|sys|mysql|performance_schema|duckdb_|system|all_|user_|dba_|v\$|gv\$|rdb\$|mon\$|sec\$)/i

const tableKey = (name: string) => name.toLowerCase()

/** Tables, views and CTEs created in the script (treated as existing) */
function madeHere(masked: string): Set<string> {
  const out = new Set<string>()
  const add = (n: string) => out.add(tableKey(n.replace(/^["`[]|["`\]]$/g, '').split('.').pop()!))
  for (const m of masked.matchAll(/\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:(?:GLOBAL\s+|LOCAL\s+)?(?:TEMP|TEMPORARY)\s+)?(?:TABLE|VIEW|MATERIALIZED\s+VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?((?:[\w$"`[\]]+\.)*[\w$"`[\]]+)/giu)) add(m[1])
  for (const m of masked.matchAll(/(?:\bWITH\s+(?:RECURSIVE\s+)?|,\s*)([\p{L}_][\p{L}\p{N}_$]*|"[^"]+")\s*(?:\([^()]*\)\s*)?AS\s*(?:NOT\s+)?(?:MATERIALIZED\s+)?\(/giu)) add(m[1])
  for (const m of masked.matchAll(/\bSELECT\b[\s\S]*?\bINTO\s+((?:[\w$"`[\]]+\.)*[\w$"`[\]]+)/giu)) add(m[1])
  return out
}

/** schema: table name -> column names (as autocomplete uses). Empty = no check */
export function lintSql(text: string, d: Dialect, schema: Record<string, string[]> | undefined): LintIssue[] {
  if (isNosql(d)) return []
  if (!schema || !Object.keys(schema).length) return []
  const tables = new Map<string, string[]>()
  for (const [k, cols] of Object.entries(schema)) tables.set(tableKey(k.split('.').pop()!), cols.map((c) => c.toLowerCase()))
  const masked = mask(text, d)
  const local = madeHere(masked)
  const issues: LintIssue[] = []
  for (const st of splitSql(text, d)) {
    const seg = masked.slice(st.from, st.to)
    const toks = tokens(seg, st.from)
    /** Alias/table name -> columns (null if the table is unknown) */
    const scope = new Map<string, string[] | null>()
    const upper = (i: number) => toks[i]?.text.toUpperCase() ?? ''
    const readName = (i: number): { parts: Tok[]; next: number } => {
      const parts = [toks[i]]
      let j = i + 1
      while (toks[j]?.text === '.' && toks[j + 1]?.name) {
        parts.push(toks[j + 1])
        j += 2
      }
      return { parts, next: j }
    }
    for (let i = 0; i < toks.length; i++) {
      const w = upper(i)
      const isFrom = w === 'FROM' || w === 'JOIN'
      if (!isFrom && w !== 'UPDATE' && !(w === 'INTO' && upper(i - 1) !== 'SELECT') && !(w === 'TABLE' && /^(TRUNCATE|ALTER|DROP|LOCK)$/.test(upper(i - 1)))) continue
      let j = i + 1
      for (;;) {
        const tk = toks[j]
        if (!tk || !tk.name || tk.text === '(') break
        const { parts, next } = readName(j)
        j = next
        // Functions / table functions: FROM generate_series(...), read_csv(...)
        if (isFrom && toks[j]?.text === '(') break
        const last = parts[parts.length - 1]
        const known = tables.get(tableKey(last.name))
        let alias = last.name
        if (upper(j) === 'AS') j++
        if (toks[j]?.name && !STOP.has(upper(j)) && toks[j].text !== ',') {
          alias = toks[j].name
          j++
        }
        const qualified = parts.length > 1
        const check = !qualified && !SYSTEM.test(last.name) && !/^[#@$]/.test(last.name) && !local.has(tableKey(last.name)) && !(d === 'sqlite' && /^temp$/i.test(last.name))
        if (check && !known && w !== 'INTO' && !(w === 'TABLE' && upper(i - 1) === 'DROP')) {
          issues.push({ from: last.from, to: last.to, severity: 'warning', message: t('없는 표예요: {name} (탐색기 정보 기준)', { name: last.name }) })
        } else if (check && !known && w === 'INTO' && upper(i - 1) === 'INSERT') {
          issues.push({ from: last.from, to: last.to, severity: 'warning', message: t('없는 표예요: {name} (탐색기 정보 기준)', { name: last.name }) })
        }
        scope.set(tableKey(alias), qualified ? null : (known ?? null))
        scope.set(tableKey(last.name), qualified ? null : (known ?? null))
        if (!isFrom || toks[j]?.text !== ',') break
        j++
      }
    }
    for (let i = 0; i + 2 < toks.length; i++) {
      const a = toks[i]
      if (!a.name || toks[i + 1].text !== '.' || !toks[i + 2].name || toks[i + 3]?.text === '.' || toks[i + 3]?.text === '(') continue
      if (toks[i - 1]?.text === '.') continue
      const cols = scope.get(tableKey(a.name))
      const c = toks[i + 2]
      if (!cols || !cols.length) continue
      if (!cols.includes(c.name.toLowerCase()) && !/^rowid$|^ctid$|^oid$|^rownum$/i.test(c.name)) {
        issues.push({ from: c.from, to: c.to, severity: 'warning', message: t('{table}에 없는 열이에요: {col} (탐색기 정보 기준)', { table: a.name, col: c.name }) })
      }
    }
  }
  return issues
}
