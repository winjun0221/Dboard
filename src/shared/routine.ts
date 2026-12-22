// Running a stored procedure or function: argument values → SQL text to run in an editor
import { kindOf, type Kind } from './compare'
import { literal, qualify, quoteIdent } from './dialect'
import { t } from './i18n'
import { mask } from './sql'
import type { Dialect } from './types'

export type ArgMode = 'in' | 'out' | 'inout'

export interface RoutineParam {
  /** Without the @ on SQL Server; '' = unnamed (PostgreSQL) */
  name: string
  type: string
  mode: ArgMode
  /** Has a default value, so it can be left out */
  optional: boolean
  /** Default as SQL ('' = unknown or none) */
  default: string
  variadic?: boolean
  /** SQL Server table type (READONLY) */
  tableType?: boolean
  /** Cursor that is shown as a result (Oracle) */
  cursor?: boolean
  /** Type that cannot be shown as a result column (Oracle records and collections) */
  opaque?: boolean
}

export interface RoutineInfo {
  kind: 'procedure' | 'function'
  name: string
  /** Oracle and Firebird package it belongs to ('' = standalone) */
  pkg: string
  params: RoutineParam[]
  /** '' for procedures */
  returns: string
  /** Returns rows, so it goes in FROM */
  rows: boolean
}

export type ArgValue = { as: 'value' | 'null' | 'default' | 'expr'; text: string }

export interface CallOptions {
  /** Oracle function: run in a PL/SQL block instead of SELECT (a function that changes data) */
  block?: boolean
}

const NUMBER = /^[+-]?(\d+(\.\d*)?|\.\d+)(e[+-]?\d+)?$/i
const NUMERIC = new Set(['tinyint', 'smallint', 'int', 'bigint', 'decimal', 'real', 'double'])
/** PostgreSQL pseudo-types that cannot be cast to */
const PSEUDO = /^("any"|any[a-z]*|record|cstring|internal|void)$/i

export const takesValue = (p: RoutineParam) => p.mode !== 'out'

export function typeKind(d: Dialect, type: string): Kind {
  if (d === 'oracle' && /^(PLS_INTEGER|BINARY_INTEGER|NATURALN?|POSITIVEN?|SIGNTYPE|SIMPLE_INTEGER)$/i.test(type)) return 'int'
  // PostgreSQL bit strings are not true/false
  if (d === 'postgres' && /^bit\b/i.test(type)) return 'other'
  return kindOf(d, type).kind
}

/** What the input starts as: the default if it has one, otherwise an empty value (SQL Server OUTPUT parameters rarely take one in; DuckDB does not say which macro parameters have a default) */
export const initialArg = (d: Dialect, p: RoutineParam): ArgValue => ({ as: p.optional && d !== 'duckdb' ? 'default' : p.tableType || p.opaque ? 'expr' : d === 'mssql' && p.mode === 'inout' ? 'null' : 'value', text: '' })

function boolOf(text: string): boolean | null {
  if (/^(true|t|yes|y|on|1)$/i.test(text)) return true
  if (/^(false|f|no|n|off|0)$/i.test(text)) return false
  return null
}

/** Why the typed value cannot be used ('' = fine) */
export function argError(d: Dialect, p: RoutineParam, v: ArgValue): string {
  if (!takesValue(p)) return ''
  if (v.as === 'expr') return v.text.trim() || p.tableType ? '' : t('SQL 식을 적어 주세요')
  if (v.as !== 'value') return ''
  const s = v.text.trim()
  const k = typeKind(d, p.type)
  if (NUMERIC.has(k) && !NUMBER.test(s)) return t('숫자를 적어 주세요')
  if (k === 'bool' && boolOf(s) === null) return t('참 또는 거짓을 골라 주세요')
  if (k === 'binary' && !/^(0x|\\x)?([0-9a-f]{2})*$/i.test(s)) return t('16진수로 적어 주세요 (예: 0x00ff)')
  if (['date', 'time', 'datetime', 'tz'].includes(k) && !s) return t('날짜나 시각을 적어 주세요')
  if (p.opaque) return t('이 타입은 SQL 식으로만 넣을 수 있어요')
  return ''
}

function dateLiteral(d: Dialect, k: string, text: string): string {
  const s = text.trim()
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(s)
  if (d === 'oracle') {
    const x = s.replace('T', ' ')
    if (dateOnly) return `DATE ${literal(d, s)}`
    if (k === 'tz') return `TO_TIMESTAMP_TZ(${literal(d, x)}, 'YYYY-MM-DD HH24:MI:SS.FF TZH:TZM')`
    return /\.\d+$/.test(x) ? `TO_TIMESTAMP(${literal(d, x)}, 'YYYY-MM-DD HH24:MI:SS.FF')` : `TO_DATE(${literal(d, x)}, 'YYYY-MM-DD HH24:MI:SS')`
  }
  // SQL Server datetime reads only these two shapes the same way in every language setting
  if (d === 'mssql' && k === 'datetime') return literal(d, dateOnly ? s.replace(/-/g, '') : s.replace(' ', 'T'))
  return literal(d, s)
}

function valueSql(d: Dialect, p: RoutineParam, text: string): string {
  const k = typeKind(d, p.type)
  const s = text.trim()
  // DuckDB macro parameters have no type
  if (d === 'duckdb' && !p.type) return NUMBER.test(s) ? s : literal(d, text)
  if (NUMERIC.has(k)) return s
  if (k === 'bool') {
    const b = boolOf(s) === true
    return d === 'oracle' ? (b ? 'TRUE' : 'FALSE') : literal(d, b)
  }
  if (k === 'binary') {
    const hex = s.replace(/^(0x|\\x)/i, '')
    return literal(d, { bin: hex, size: hex.length / 2 })
  }
  if (['date', 'datetime', 'tz'].includes(k)) return dateLiteral(d, k, text)
  return literal(d, text)
}

function argSql(d: Dialect, p: RoutineParam, v: ArgValue): string {
  // PostgreSQL picks among same-named functions by the argument types
  const cast = (x: string) => (d !== 'postgres' || PSEUDO.test(p.type) ? x : `${/^[+-]/.test(x) ? `'${x}'` : x}::${p.type}`)
  if (v.as === 'null') return cast('NULL')
  if (v.as === 'expr') return v.text.trim()
  return cast(valueSql(d, p, v.text))
}

/** Arguments by position; a default in the middle is written out because only trailing ones can be left out */
function positional(d: Dialect, list: { p: RoutineParam; v: ArgValue }[], out?: (p: RoutineParam) => string): string {
  let n = list.length
  while (n > 0 && list[n - 1].v.as === 'default' && (list[n - 1].p.mode === 'in' || !out)) n--
  const named = d === 'duckdb'
  let skipped = false
  const parts: string[] = []
  for (const { p, v } of list.slice(0, n)) {
    if (p.mode === 'out' && out) {
      parts.push(out(p))
      continue
    }
    if (v.as === 'default') {
      if (named) {
        skipped = true
        continue
      }
      if (!p.default) throw new Error(t('"{name}"의 기본값을 알 수 없어요. 값을 적어 주세요.', { name: p.name }))
      parts.push(p.default)
      continue
    }
    const x = out && p.mode === 'inout' ? out(p) : argSql(d, p, v)
    parts.push((p.variadic ? 'VARIADIC ' : '') + (named && skipped ? `${quoteIdent(d, p.name)} := ` : '') + x)
  }
  return parts.join(', ')
}

const uniqueName = (base: string, used: Set<string>): string => {
  let name = base
  for (let i = 2; used.has(name.toLowerCase()); i++) name = `${base}_${i}`
  used.add(name.toLowerCase())
  return name
}

function mssqlCall(where: { db: string; schema: string }, r: RoutineInfo, args: ArgValue[]): string {
  const d = 'mssql' as const
  const q = (n: string) => quoteIdent(d, n)
  const name = qualify(d, { db: '', schema: where.schema, table: r.name })
  const declare: string[] = []
  if (r.kind === 'function') {
    const parts = r.params.map((p, i) => {
      if (p.tableType) {
        declare.push(`DECLARE @${p.name} ${p.type};`)
        if (args[i].as === 'expr' && args[i].text.trim()) declare.push(`INSERT INTO @${p.name} ${args[i].text.trim()};`)
        return '@' + p.name
      }
      return args[i].as === 'default' ? 'DEFAULT' : argSql(d, p, args[i])
    })
    const call = `${name}(${parts.join(', ')})`
    return [...declare, r.rows ? `SELECT * FROM ${call};` : `SELECT ${call} AS ${q(r.name)};`].join('\n')
  }
  const used = new Set(r.params.map((p) => p.name.toLowerCase()))
  const parts: string[] = []
  const shown: string[] = []
  r.params.forEach((p, i) => {
    const v = args[i]
    if (p.tableType) {
      declare.push(`DECLARE @${p.name} ${p.type};`)
      if (v.as === 'expr' && v.text.trim()) declare.push(`INSERT INTO @${p.name} ${v.text.trim()};`)
      parts.push(`@${p.name} = @${p.name}`)
    } else if (p.mode !== 'in') {
      const start = p.mode === 'inout' && v.as !== 'default' ? ` = ${argSql(d, p, v)}` : ''
      declare.push(`DECLARE @${p.name} ${p.type}${start};`)
      parts.push(`@${p.name} = @${p.name} OUTPUT`)
      shown.push(`@${p.name} AS ${q(p.name)}`)
    } else if (v.as === 'expr') {
      // EXEC takes only constants and variables
      declare.push(`DECLARE @${p.name} ${p.type} = ${v.text.trim()};`)
      parts.push(`@${p.name} = @${p.name}`)
    } else if (v.as !== 'default') parts.push(`@${p.name} = ${argSql(d, p, v)}`)
  })
  const rc = uniqueName('return_value', used)
  shown.push(`@${rc} AS ${q(rc)}`)
  return [...declare, `DECLARE @${rc} int;`, `EXEC @${rc} = ${name}${parts.length ? '\n  ' + parts.join(',\n  ') : ''};`, `SELECT ${shown.join(', ')};`].join('\n')
}

function oracleVarType(p: RoutineParam): string {
  if (p.cursor) return 'SYS_REFCURSOR'
  // A CHAR variable would pad the value
  if (/^N(VARCHAR2|CHAR)$/i.test(p.type)) return 'NVARCHAR2(4000)'
  if (/^(VARCHAR2|CHAR)$/i.test(p.type)) return 'VARCHAR2(32767)'
  return /^RAW$/i.test(p.type) ? 'RAW(32767)' : p.type
}

function oracleCall(where: { db: string; schema: string }, r: RoutineInfo, args: ArgValue[], o: CallOptions): string {
  const d = 'oracle' as const
  const q = (n: string) => quoteIdent(d, n)
  const name = [where.schema, r.pkg, r.name].filter(Boolean).map(q).join('.')
  const ins = r.params.flatMap((p, i) => (p.mode === 'in' && args[i].as !== 'default' ? [`${q(p.name)} => ${argSql(d, p, args[i])}`] : []))
  const boolArg = r.params.some((p) => typeKind(d, p.type) === 'bool')
  if (r.kind === 'function' && r.rows) return `SELECT * FROM TABLE(${name}(${ins.join(', ')}));`
  const plain = r.kind === 'function' && r.params.every((p) => p.mode === 'in') && !boolArg && typeKind(d, r.returns) !== 'bool' && !/CURSOR/i.test(r.returns)
  if (plain && !o.block) return `SELECT ${name}(${ins.join(', ')}) AS ${q(r.name)} FROM dual;`

  const used = new Set<string>()
  const varOf = (n: string) => uniqueName('v_' + (/^[a-z][a-z0-9_]{0,25}$/i.test(n) ? n.toLowerCase() : 'arg'), used)
  const declare: string[] = []
  const after: string[] = []
  const cells: string[] = []
  const show = (p: RoutineParam, v: string, label: string) => {
    if (p.cursor) after.push(`DBMS_SQL.RETURN_RESULT(${v});`)
    else if (typeKind(d, p.type) === 'bool') {
      // BOOLEAN is not a SQL type before 23ai
      const text = uniqueName(v + '_text', used)
      declare.push(`${text} VARCHAR2(5);`)
      after.push(`${text} := CASE WHEN ${v} THEN 'TRUE' WHEN NOT ${v} THEN 'FALSE' END;`)
      cells.push(`${text} AS ${q(label)}`)
    } else if (!p.opaque) cells.push(`${v} AS ${q(label)}`)
  }
  const parts: string[] = []
  r.params.forEach((p, i) => {
    if (p.mode === 'in') {
      if (args[i].as !== 'default') parts.push(`${q(p.name)} => ${argSql(d, p, args[i])}`)
      return
    }
    const v = varOf(p.name)
    declare.push(`${v} ${oracleVarType(p)}${p.mode === 'inout' && args[i].as !== 'default' && args[i].as !== 'null' ? ` := ${argSql(d, p, args[i])}` : ''};`)
    parts.push(`${q(p.name)} => ${v}`)
    show(p, v, p.name)
  })
  let result = ''
  if (r.kind === 'function') {
    const p: RoutineParam = { name: r.name, type: r.returns, mode: 'out', optional: false, default: '', cursor: /CURSOR/i.test(r.returns) }
    result = varOf('result')
    declare.push(`${result} ${oracleVarType(p)};`)
    show(p, result, r.name)
  }
  if (cells.length) {
    const c = uniqueName('v_out', used)
    declare.push(`${c} SYS_REFCURSOR;`)
    after.push(`OPEN ${c} FOR SELECT ${cells.join(', ')} FROM dual;`, `DBMS_SQL.RETURN_RESULT(${c});`)
  }
  const call = `${result ? result + ' := ' : ''}${name}${parts.length ? `(${parts.join(', ')})` : ''};`
  return `${declare.length ? 'DECLARE\n' + declare.map((x) => '  ' + x).join('\n') + '\n' : ''}BEGIN\n${[call, ...after].map((x) => '  ' + x).join('\n')}\nEND;`
}

/** The script to run; args line up with r.params (values of OUT parameters are ignored) */
export function callSql(d: Dialect, where: { db: string; schema: string }, r: RoutineInfo, args: ArgValue[], o: CallOptions = {}): string {
  const q = (n: string) => quoteIdent(d, n)
  if (d === 'mssql') return mssqlCall(where, r, args)
  if (d === 'oracle') return oracleCall(where, r, args, o)
  const name = r.pkg ? `${q(r.pkg)}.${q(r.name)}` : qualify(d, { db: where.db, schema: where.schema, table: r.name })
  const all = r.params.map((p, i) => ({ p, v: args[i] }))
  const ins = all.filter((x) => takesValue(x.p))
  if (d === 'mysql') {
    if (r.kind === 'function') return `SELECT ${name}(${positional(d, ins)}) AS ${q(r.name)};`
    const variable = (p: RoutineParam) => '@' + (/^\w+$/.test(p.name) ? p.name : q(p.name))
    const outs = all.filter((x) => x.p.mode !== 'in')
    return [
      ...outs.map(({ p, v }) => `SET ${variable(p)} = ${p.mode === 'inout' && v.as !== 'default' ? argSql(d, p, v) : 'NULL'};`),
      `CALL ${name}(${positional(d, all, variable)});`,
      ...(outs.length ? [`SELECT ${outs.map(({ p }) => `${variable(p)} AS ${q(p.name)}`).join(', ')};`] : []),
    ].join('\n')
  }
  if (d === 'postgres') {
    if (r.kind === 'procedure') return `CALL ${name}(${positional(d, all.map((x) => (x.p.mode === 'out' ? { p: x.p, v: { as: 'expr', text: 'NULL' } as ArgValue } : x)))});`
    return r.rows ? `SELECT * FROM ${name}(${positional(d, ins)});` : `SELECT ${name}(${positional(d, ins)}) AS ${q(r.name)};`
  }
  const list = positional(d, ins)
  if (d === 'firebird') {
    if (r.kind === 'function') return `SELECT ${name}(${list}) AS ${q(r.name)} FROM RDB$DATABASE;`
    return `${r.rows ? 'SELECT * FROM' : 'EXECUTE PROCEDURE'} ${name}${list ? `(${list})` : ''};`
  }
  return r.rows ? `SELECT * FROM ${name}(${list});` : `SELECT ${name}(${list}) AS ${q(r.name)};`
}

/** Defaults written in the header of a CREATE statement (SQL Server and MariaDB do not list them); keys are lower case without @ */
export function headerDefaults(d: 'mssql' | 'mysql', source: string, names: string[]): Record<string, string> {
  const m = mask(source, d)
  const out: Record<string, string> = {}
  let from = 0
  for (const name of names) {
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    // MySQL names may be quoted, and the mask blanks quoted names
    const text = d === 'mssql' ? m : source
    const at = new RegExp(d === 'mssql' ? `@${esc}(?![\\w@$#])` : `(?:\`${esc}\`|(?<![\\w$])${esc}(?![\\w$]))`, 'iu').exec(text.slice(from))
    if (!at) continue
    let i = from + at.index + at[0].length
    if (d === 'mssql') i += /^\s*AS\b/i.exec(m.slice(i))?.[0].length ?? 0
    let depth = 0
    let start = -1
    for (; i < m.length; i++) {
      const c = m[i]
      if (c === '(') depth++
      else if (c === ')') {
        if (depth === 0) break
        depth--
      } else if (depth === 0) {
        if (c === ',') break
        const word = /[\w@$#]/.test(m[i - 1] ?? '') ? null : /^(AS|WITH|FOR|OUTPUT|OUT|READONLY|DEFAULT)\b/i.exec(m.slice(i, i + 12))?.[1].toUpperCase()
        if (d === 'mssql' && word && word !== 'DEFAULT') break
        if (start < 0 && (d === 'mssql' ? c === '=' : word === 'DEFAULT')) {
          start = i + (d === 'mssql' ? 1 : 7)
          i = start - 1
        }
      }
    }
    if (start >= 0) out[name.toLowerCase()] = source.slice(start, i).trim()
    from = i
  }
  return out
}
