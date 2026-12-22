// Schema compare for things defined by SQL text (views, routines, triggers, …): same or not, and statements that recreate the source's version on the target
import { dropExtraSql, objectSql, wrapDdl } from './alter'
import { quoteIdent } from './dialect'
import { tokenize, type Tok } from './select'
import { FB_PSQL_HEAD, isPlsql, splitSql } from './sql'
import { ident } from './sqlassist'
import { t } from './i18n'
import type { Dialect, ExtraKind, ExtraObject, ObjectKind, TableDesign } from './types'

export type CodeKind = 'view' | Extract<ExtraKind, 'function' | 'procedure' | 'package' | 'trigger' | 'event' | 'synonym' | 'type' | 'domain' | 'sequence'>

/** Where one side's objects live */
export interface Home {
  db: string
  schema: string
  /** Lower-cased names of the objects there: `x.y` is only a qualified name when y is one of them (a column otherwise) */
  names: Set<string>
}

/** Qualifiers an object of this place may carry, outermost first */
const pathOf = (d: Dialect, h: Home): string[] => (d === 'firebird' ? [] : d === 'mysql' || d === 'clickhouse' || d === 'sqlite' ? [h.db] : [h.db, h.schema])

const low = (s: string) => s.toLowerCase()
const isName = (x: Tok | undefined): x is Tok => x?.kind === 'word' || x?.kind === 'name'
const isDot = (x: Tok | undefined) => x?.kind === 'punct' && x.text === '.'
const read = (sql: string, d: Dialect) => tokenize(sql, d, Infinity)

/** How many qualifier parts of `path` start at token i (0 = none) */
function qualifiedAt(toks: Tok[], i: number, path: string[], names: Set<string>): number {
  if (!isName(toks[i]) || isDot(toks[i - 1])) return 0
  for (let from = 0; from < path.length; from++) {
    const parts = path.slice(from)
    if (parts.every((p, k) => isName(toks[i + k * 2]) && low(toks[i + k * 2].text) === low(p) && isDot(toks[i + k * 2 + 1])) && isName(toks[i + parts.length * 2]) && names.has(low(toks[i + parts.length * 2].text))) return parts.length
  }
  return 0
}

const DOLLAR = /^(\$\w*\$)([\s\S]*)\1$/
/** PostgreSQL function bodies are strings; look inside only when they are SQL */
const sqlBody = (toks: Tok[]) => toks.some((x, i) => x.up === 'LANGUAGE' && /^(sql|plpgsql)$/i.test(toks[i + 1]?.text.replace(/'/g, '') ?? ''))

/** `DEFINER = user@host` of MySQL and `DEFINER = user` of ClickHouse: [first token, token after] */
function definerAt(toks: Tok[], i: number): number {
  if (toks[i].up !== 'DEFINER' || toks[i + 1]?.text !== '=') return 0
  let k = i + 3
  if (toks[k]?.text === '@') k += 2
  else if (toks[k]?.text === '(') k += 2
  return k
}

/** Text that is equal when only layout, case of names, comments, the owner or the place differ */
export function normCode(d: Dialect, sql: string, home: Home, deep = true): string {
  const toks = read(sql, d)
  const path = pathOf(d, home)
  const inside = d === 'postgres' && deep && sqlBody(toks)
  const out: string[] = []
  for (let i = 0; i < toks.length; i++) {
    const x = toks[i]
    if (deep && out.length < 12 && definerAt(toks, i)) {
      i = definerAt(toks, i) - 1
      continue
    }
    const q = qualifiedAt(toks, i, path, home.names)
    if (q) {
      i += q * 2 - 1
      continue
    }
    // CREATE [OR REPLACE | OR ALTER]
    if (deep && out.length === 1 && out[0] === 'create' && x.up === 'OR') {
      i++
      continue
    }
    const body = inside && x.kind === 'string' ? DOLLAR.exec(x.text) : null
    out.push(body ? normCode(d, body[2], home, false) : x.kind === 'string' ? x.text : deep && x.up === 'PROC' ? 'procedure' : low(x.text))
  }
  while (out.length && (out[out.length - 1] === ';' || out[out.length - 1] === '/')) out.pop()
  return out.join(' ')
}

/** Same text with the source's db/schema replaced by the target's */
export function moveCode(d: Dialect, sql: string, from: Home, to: Home, quote = quoteIdent): string {
  const [a, b] = [pathOf(d, from), pathOf(d, to)]
  if (a.every((x, i) => x === b[i])) return sql
  const toks = read(sql, d)
  const inside = d === 'postgres' && sqlBody(toks)
  let out = ''
  let at = 0
  const put = (x: Tok, text: string) => {
    out += sql.slice(at, x.from) + text
    at = x.to
  }
  toks.forEach((x, i) => {
    const q = qualifiedAt(toks, i, a, from.names)
    for (let k = 0; k < q; k++) put(toks[i + k * 2], quote(d, b[b.length - q + k]))
    const body = inside && x.kind === 'string' ? DOLLAR.exec(x.text) : null
    if (body) put(x, body[1] + moveCode(d, body[2], from, to) + body[1])
  })
  return out + sql.slice(at)
}

/** Column types and defaults may name the source's own types and sequences. What means the same as `old` keeps the target's spelling */
export function moveDesign(d: Dialect, x: TableDesign, from: Home, to: Home, old: TableDesign | null): TableDesign {
  const had = new Map((old?.columns ?? []).map((c) => [low(c.name), c]))
  const move = (s: string, was: string | undefined) => {
    const out = moveCode(d, s, from, to).replace(/'((?:[^']|'')+)'::regclass/g, (_, n: string) => `'${moveCode(d, n, from, to, ident)}'::regclass`)
    return was !== undefined && s && normCode(d, out, to) === normCode(d, was, to) ? was : out
  }
  return {
    ...x,
    columns: x.columns.map((c) => ({ ...c, type: move(c.type, had.get(low(c.name))?.type), default: move(c.default, had.get(low(c.name))?.default) })),
    checks: x.checks.map((c) => ({ ...c, expr: move(c.expr, undefined) })),
  }
}

/** Names used in the text, for putting what is used before what uses it */
export function namesIn(d: Dialect, sql: string): Set<string> {
  const out = new Set<string>()
  for (const x of read(sql, d)) {
    if (isName(x)) out.add(low(x.text))
    const body = d === 'postgres' && x.kind === 'string' ? DOLLAR.exec(x.text) : null
    if (body) for (const n of namesIn(d, body[2])) out.add(n)
  }
  return out
}

function dropDefiner(d: Dialect, sql: string): string {
  if (d !== 'mysql' && d !== 'clickhouse') return sql
  const toks = read(sql, d)
  const i = toks.slice(0, 40).findIndex((_, k) => definerAt(toks, k) > 0)
  if (i < 0) return sql
  const end = toks[definerAt(toks, i)]?.from ?? toks[toks.length - 1].to
  return sql.slice(0, toks[i].from) + sql.slice(end)
}

/** SQL Server keeps the text as it was typed (old name after sp_rename, no schema): write the real name in the header */
export function mssqlHeader(sql: string, verb: 'CREATE' | 'ALTER', name: string): string {
  const toks = read(sql, 'mssql')
  const at = toks.findIndex((x) => x.up === 'CREATE')
  let k = at + 1
  if (toks[k]?.up === 'OR') k += 2
  const word = toks[k]
  if (at < 0 || !/^(PROC|PROCEDURE|FUNCTION|VIEW|TRIGGER)$/.test(word?.up ?? '') || !isName(toks[k + 1])) return sql
  k++
  while (isDot(toks[k + 1])) k += 2
  return `${sql.slice(0, toks[at].from)}${verb} ${word.up} ${name}${sql.slice(toks[k].to)}`
}

const insertOrReplace = (sql: string) => sql.replace(/^\s*CREATE\s+(?!OR\s+REPLACE\b)/i, 'CREATE OR REPLACE ')

/** Text before LANGUAGE of a pg_get_functiondef: arguments and return type, which OR REPLACE cannot change */
const pgSignature = (sql: string) => sql.split(/\n\s*LANGUAGE\s/)[0]

export interface CodeObject {
  kind: CodeKind
  x: ExtraObject
  sql: string
  materialized?: boolean
}

export function dropCode(d: Dialect, home: Home, o: Omit<CodeObject, 'sql'>): string {
  if (o.kind !== 'view') return dropExtraSql(d, home, o.x)
  const [sql] = objectSql(d, { db: home.db, schema: home.schema, table: o.x.name }, 'view', 'drop')
  return o.materialized && d !== 'clickhouse' ? sql.replace('DROP VIEW', 'DROP MATERIALIZED VIEW') : sql
}

export interface CodeSql {
  statements: string[]
  warnings: string[]
}

/** Statements that put the source's object on the target; `old` = what the target has under that name */
export function codeSql(d: Dialect, src: CodeObject, from: Home, to: Home, old: CodeObject | null, viewFits = true): CodeSql {
  const warnings: string[] = []
  const x = { ...src.x, name: old?.x.name ?? src.x.name }
  const moved = dropDefiner(d, moveCode(d, src.sql, from, to))
  const parts = d === 'oracle' || d === 'firebird' || d === 'duckdb' ? splitSql(moved, d).map((s) => s.text) : [d === 'mssql' ? moved : moved.replace(/[\s;]+$/, '')]
  const done = (list: string[]): CodeSql => {
    if (list.length > 1 && (d === 'mysql' || d === 'oracle' || d === 'clickhouse')) warnings.push(t('{db}은(는) 구조를 바꾸는 문장을 되돌릴 수 없어요. 중간에 오류가 나면 그 앞까지는 바뀐 채로 남아요.', { db: { mysql: 'MySQL', oracle: 'Oracle', clickhouse: 'ClickHouse' }[d] }))
    return { statements: list.length > 1 || d === 'firebird' ? wrapDdl(d, list) : list, warnings }
  }
  const named = d === 'mssql' && src.kind !== 'type' && src.kind !== 'synonym' && src.kind !== 'sequence'
  const create = named ? [mssqlHeader(parts[0], 'CREATE', `${quoteIdent(d, to.schema || 'dbo')}.${quoteIdent(d, x.name)}`)] : parts
  if (!old) return done(create)
  // Domains, types and sequences hold data or are used by columns
  if (src.kind === 'type' || src.kind === 'domain' || src.kind === 'sequence') return { statements: [], warnings: [t('이미 있는 타입·도메인은 SQL을 만들지 않아요. 원본의 정의를 보고 직접 맞춰 주세요.')] }
  if (src.materialized || old.materialized) return { statements: [], warnings: [t('구체화 뷰는 다시 만들면 데이터를 새로 계산해야 해서 SQL을 만들지 않아요.')] }

  const again = () => done([dropCode(d, to, old), ...create])
  const moves = src.kind === 'trigger' && low(src.x.table) !== low(old.x.table)
  switch (d) {
    case 'sqlite':
      return again()
    case 'mssql':
      if (moves || src.kind === 'synonym') return again()
      return done([mssqlHeader(parts[0], 'ALTER', `${quoteIdent(d, to.schema || 'dbo')}.${quoteIdent(d, x.name)}`)])
    case 'mysql':
      return src.kind === 'view' ? done(create.map(insertOrReplace)) : again()
    case 'postgres':
      if (src.kind === 'trigger') return again()
      if (src.kind === 'view') {
        if (!viewFits) warnings.push(t('열이 달라서 지우고 다시 만들어요. 이 뷰에 준 권한은 다시 줘야 하고, 이 뷰를 쓰는 다른 뷰가 있으면 실패해요.'))
        return viewFits ? done(create) : again()
      }
      if (normCode(d, pgSignature(src.sql), from) === normCode(d, pgSignature(old.sql), to)) return done(create)
      warnings.push(t('받는 값이나 돌려주는 값이 달라서 지우고 다시 만들어요. 권한은 다시 줘야 하고, 이것을 쓰는 뷰·트리거가 있으면 실패해요.'))
      return again()
    case 'oracle':
      return moves ? again() : done(create)
    default:
      return done(d === 'firebird' ? create : create.map(insertOrReplace))
  }
}

/** Statements as one script: what each DB's own tools (and this app's editor) need between them */
export function asScript(d: Dialect, statements: string[]): string {
  if (d === 'mssql') return statements.join('\nGO\n')
  return statements.map((x) => {
    const s = x.replace(/[\s;]+$/, '')
    if (d === 'oracle' && isPlsql(x)) return `${s};\n/`
    if (d === 'firebird' && FB_PSQL_HEAD.test(x)) return `SET TERM ^ ;\n${s}^\nSET TERM ; ^`
    if (d === 'mysql' && /^\s*CREATE\b[^;]*\bBEGIN\b/i.test(x)) return `DELIMITER $$\n${s}$$\nDELIMITER ;`
    return s + ';'
  }).join('\n')
}

const KIND_ORDER: (ObjectKind | ExtraKind)[] = ['table', 'view', 'function', 'procedure', 'package', 'trigger', 'event', 'synonym', 'sequence', 'type', 'domain']
export const kindRank = (k: ObjectKind | ExtraKind) => KIND_ORDER.indexOf(k)
