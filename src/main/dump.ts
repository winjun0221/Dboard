// SQL dump writer (structure DDL + data INSERTs) and SQL file runner; no Electron, so vitest tests it directly
// Order: (DROP) → table CREATE (FK parents first) → data → triggers (SQLite) → views (after any views they use)
import fs from 'node:fs'
import path from 'node:path'
import { firebirdRestartIdentity, literal, qualify, quoteIdent } from '../shared/dialect'
import { decodeText, detectEncoding } from '../shared/csv'
import { t } from '../shared/i18n'
import { ddlReferences, isPlsql, referencedTables, splitSql } from '../shared/sql'
import type { Cell, ColumnInfo, Dialect, DumpObject, DumpOptions, SqlFileResult, TableRef } from '../shared/types'
import type { DriverModule, Session } from './drivers/base'
import { errorMessage } from './errors'

/** Split an INSERT statement when it grows beyond this length */
const MAX_STATEMENT = 1_000_000
/** SQL Server: GO after this many INSERTs to keep batches small */
const GO_EVERY = 50
const MAX_SQL_FILE = 256 * 1024 * 1024

/** Puts deps(x) before x, keeping the original order where possible; on cycles the rest keep original order */
export function orderByDeps<T>(items: T[], deps: (x: T) => T[]): T[] {
  const set = new Set(items)
  const need = new Map(items.map((x) => [x, new Set(deps(x).filter((y) => y !== x && set.has(y)))]))
  const out: T[] = []
  const done = new Set<T>()
  while (out.length < items.length) {
    const next = items.find((x) => !done.has(x) && [...need.get(x)!].every((y) => done.has(y)))
    const pick = next ?? items.find((x) => !done.has(x))!
    out.push(pick)
    done.add(pick)
  }
  return out
}

interface Item {
  obj: DumpObject
  ref: TableRef
  /** Name used in the script (SQLite/MySQL omit the DB so it can be loaded into another DB) */
  name: string
  ddl: string
  cols: ColumnInfo[]
}

function scriptName(d: Dialect, ref: TableRef): string {
  if (d === 'postgres' || d === 'oracle' || d === 'duckdb') return qualify(d, { db: '', schema: ref.schema, table: ref.table })
  if (d === 'mssql') return `${quoteIdent(d, ref.schema || 'dbo')}.${quoteIdent(d, ref.table)}`
  return quoteIdent(d, ref.table)
}

/** Oracle string literals max out at 4000 bytes → long CLOB values are joined from TO_CLOB pieces */
function oracleLongText(v: string): string {
  const parts: string[] = []
  for (let i = 0; i < v.length; i += 1000) parts.push(`TO_CLOB(${literal('oracle', v.slice(i, i + 1000))})`)
  return parts.join(' || ')
}

/**
 * SQL Server datetime parses 'YYYY-MM-DD hh:mm:ss' differently per language setting → use ISO 8601 (T).
 * Oracle dates use TO_DATE/TO_TIMESTAMP so they don't depend on the session format
 */
function cellLiteral(d: Dialect, v: Cell, type: string): string {
  if (d === 'mssql' && typeof v === 'string' && /^(small)?datetime/i.test(type)) return literal(d, v.replace(/^(\d{4}-\d{2}-\d{2}) /, '$1T'))
  if (d === 'oracle' && typeof v === 'string') {
    if (/^DATE$/i.test(type)) return `TO_DATE(${literal(d, v)}, 'YYYY-MM-DD HH24:MI:SS')`
    if (/^TIMESTAMP.*TIME ZONE/i.test(type)) return `TO_TIMESTAMP_TZ(${literal(d, v)}, 'YYYY-MM-DD HH24:MI:SS.FF TZH:TZM')`
    if (/^TIMESTAMP/i.test(type)) return `TO_TIMESTAMP(${literal(d, v)}, 'YYYY-MM-DD HH24:MI:SS.FF')`
    if (/^N?CLOB$/i.test(type) && v.length > 1000) return oracleLongText(v)
  }
  return literal(d, v)
}

/** Append ; (SQL Server separates with GO, Oracle PL/SQL with a / line) */
function statementEnd(d: Dialect, sql: string): string {
  const s = sql.trim()
  if (d === 'mssql') return s + '\nGO\n'
  if (d === 'oracle' && isPlsql(s)) return (s.endsWith(';') ? s : s + ';') + '\n/\n'
  return (s.endsWith(';') ? s : s + ';') + '\n'
}

/** No DROP … IF EXISTS up to Oracle 19c → block that ignores ORA-00942 */
function dropSql(d: Dialect, word: string, name: string): string {
  if (d !== 'oracle') return `DROP ${word} IF EXISTS ${name};`
  const stmt = `DROP ${word} ${name}${word === 'TABLE' ? ' CASCADE CONSTRAINTS' : ''}`
  return `BEGIN\n  EXECUTE IMMEDIATE '${stmt.replace(/'/g, "''")}';\nEXCEPTION WHEN OTHERS THEN\n  IF SQLCODE != -942 AND SQLCODE != -12003 THEN RAISE; END IF;\nEND;\n/`
}

/** Firebird: drop only if present (used inside SET TERM ^) */
function firebirdDrop(word: 'TABLE' | 'VIEW', name: string): string {
  const stmt = `DROP ${word} ${quoteIdent('firebird', name)}`
  return `EXECUTE BLOCK AS BEGIN IF (EXISTS (SELECT 1 FROM RDB$RELATIONS WHERE RDB$RELATION_NAME = ${literal('firebird', name)})) THEN EXECUTE STATEMENT ${literal('firebird', stmt)}; END^`
}

function writer(file: string) {
  const out = fs.createWriteStream(file, { encoding: 'utf8' })
  let failed: Error | null = null
  out.on('error', (e) => {
    failed = e
  })
  const write = (s: string) => new Promise<void>((resolve, reject) => {
    if (failed) return reject(failed)
    if (out.write(s)) return resolve()
    const done = (e?: Error) => {
      out.off('drain', done)
      out.off('error', done)
      if (e) reject(e)
      else resolve()
    }
    out.on('drain', done)
    out.on('error', done)
  })
  const end = () => new Promise<void>((resolve, reject) => out.end((e?: Error | null) => (e ? reject(e) : resolve())))
  return { write, end, destroy: () => out.destroy() }
}

const stamp = () => {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

export async function writeDump(
  s: Session,
  mod: DriverModule,
  db: string,
  schema: string,
  objects: DumpObject[],
  file: string,
  o: DumpOptions,
  about: { conn: string; version: string },
): Promise<{ tables: number; views: number; rows: number }> {
  const d = mod.dialect
  const items: Item[] = []
  for (const obj of objects) {
    const ref = { db, schema, table: obj.name }
    let ddl = await mod.ddl(s, ref, obj.kind)
    // MySQL views: drop DEFINER and the DB name so they load into other DBs/accounts
    if (d === 'mysql' && obj.kind === 'view') ddl = ddl.replace(/\sDEFINER=`(?:[^`]|``)*`@`(?:[^`]|``)*`/, '').split(quoteIdent(d, db) + '.').join('')
    // ClickHouse SHOW CREATE adds the DB name → strip it so it loads into other DBs
    if (d === 'clickhouse') ddl = ddl.replace(/^(\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:TABLE|VIEW|MATERIALIZED\s+VIEW|DICTIONARY)\s+(?:IF\s+NOT\s+EXISTS\s+)?)(?:`(?:[^`\\]|\\.)+`|[\w$]+)\./i, '$1')
    const cols = obj.kind === 'table' ? await mod.columns(s, ref) : []
    items.push({ obj, ref, name: scriptName(d, ref), ddl, cols })
  }
  const byName = (list: Item[]) => new Map(list.map((x) => [x.obj.name.toLowerCase(), x]))
  const pick = (map: Map<string, Item>, names: string[]) => names.map((n) => map.get(n.toLowerCase())).filter((x): x is Item => !!x)
  const tableList = items.filter((x) => x.obj.kind === 'table')
  const viewList = items.filter((x) => x.obj.kind === 'view')
  const tableMap = byName(tableList)
  const viewMap = byName(viewList)
  const tables = orderByDeps(tableList, (x) => pick(tableMap, ddlReferences(x.ddl, d)))
  const views = orderByDeps(viewList, (x) => pick(viewMap, referencedTables(x.ddl, d)))

  const w = writer(file)
  let rows = 0
  try {
    const kinds = o.structure && o.data ? t('구조 + 데이터') : o.structure ? t('구조만 (DDL)') : t('데이터만')
    await w.write([
      `-- ${t('DBoard SQL 덤프')}`,
      `-- ${t('접속')}: ${about.conn}${about.version ? ` (${about.version.split('\n')[0].slice(0, 80)})` : ''}`,
      `-- DB: ${db}${schema ? ` · ${t('스키마')}: ${schema}` : ''}`,
      `-- ${t('표 {t}개 · 뷰 {v}개 · {kinds}', { t: tables.length, v: o.structure ? views.length : 0, kinds })}`,
      `-- ${stamp()}`,
      '',
      '',
    ].join('\n'))
    if (d === 'sqlite') await w.write('PRAGMA foreign_keys = OFF;\nBEGIN TRANSACTION;\n\n')
    else if (d === 'mysql') await w.write('SET NAMES utf8mb4;\nSET FOREIGN_KEY_CHECKS = 0;\n\n')
    else if (d === 'postgres') await w.write("SET client_encoding = 'UTF8';\nSET standard_conforming_strings = on;\nBEGIN;\n\n")
    else if (d === 'duckdb') await w.write('BEGIN TRANSACTION;\n\n')
    else if (d === 'mssql') await w.write('SET NOCOUNT ON;\nGO\n\n')
    // Firebird: rows can't be inserted into a table created in the same transaction, so structure commits per statement and data uses one SET TRANSACTION … COMMIT
    else if (d === 'firebird' && !o.structure) await w.write('SET TRANSACTION;\n\n')

    // DROP only when recreating (with structure); a data-only dump must not drop tables
    if (o.drop && o.structure) {
      const drops: string[] = []
      for (const v of [...views].reverse()) drops.push(dropSql(d, /^\s*CREATE\s+MATERIALIZED\s+VIEW/i.test(v.ddl) ? 'MATERIALIZED VIEW' : 'VIEW', v.name))
      for (const x of [...tables].reverse()) drops.push(dropSql(d, 'TABLE', x.name))
      if (d === 'firebird') {
        // No DROP … IF EXISTS → drop-if-present block
        const fb = [...[...views].reverse(), ...[...tables].reverse()].map((x) => firebirdDrop(x.obj.kind === 'view' ? 'VIEW' : 'TABLE', x.obj.name))
        if (fb.length) await w.write(`SET TERM ^ ;\n${fb.join('\n')}\nSET TERM ; ^\n\n`)
      } else if (drops.length) await w.write(drops.join('\n') + (d === 'mssql' ? '\nGO\n\n' : '\n\n'))
    }

    // Triggers after the data so they don't fire during insert
    const later: string[] = []
    if (o.structure) {
      for (const x of tables) {
        await w.write(`-- ${t('표')}: ${x.obj.name}\n`)
        if (d === 'mssql') {
          await w.write(statementEnd(d, x.ddl.replace(/\n\s*GO\s*$/i, '')) + '\n')
          continue
        }
        for (const st of splitSql(x.ddl, d)) {
          if (/^CREATE\s+(TEMP\s+|TEMPORARY\s+)?TRIGGER\b/i.test(st.text)) later.push(statementEnd(d, st.text))
          else await w.write(statementEnd(d, st.text))
        }
        await w.write('\n')
      }
    }

    if (d === 'firebird' && o.structure && o.data) await w.write('COMMIT;\nSET TRANSACTION;\n\n')
    if (o.data) {
      for (const x of tables) rows += await writeRows(s, d, x, o, w.write)
    }

    if (later.length) await w.write(`-- ${t('트리거')}\n` + later.join('') + '\n')
    if (o.structure) {
      for (const v of views) await w.write(`-- ${t('뷰')}: ${v.obj.name}\n` + statementEnd(d, v.ddl) + '\n')
    }

    if (d === 'sqlite' || d === 'postgres' || d === 'duckdb' || d === 'oracle' || d === 'firebird') await w.write('COMMIT;\n')
    else if (d === 'mysql') await w.write('SET FOREIGN_KEY_CHECKS = 1;\n')
    await w.end()
  } catch (e) {
    w.destroy()
    // Remove the partially written file
    fs.rmSync(file, { force: true })
    throw e
  }
  return { tables: tables.length, views: o.structure ? views.length : 0, rows }
}

async function writeRows(s: Session, d: Dialect, x: Item, o: DumpOptions, write: (s: string) => Promise<void>): Promise<number> {
  const cols = x.cols.filter((c) => !c.generated)
  if (cols.length === 0) return 0
  const types = cols.map((c) => c.type)
  const identity = d === 'mssql' && cols.some((c) => c.autoIncrement)
  const override = d === 'postgres' && /GENERATED\s+ALWAYS\s+AS\s+IDENTITY/i.test(x.ddl) ? ' OVERRIDING SYSTEM VALUE' : ''
  const head = `INSERT INTO ${x.name} (${cols.map((c) => quoteIdent(d, c.name)).join(', ')})${override} VALUES\n`
  // Oracle has no multi-row VALUES up to 19c: one row at a time
  const batch = d === 'oracle' || d === 'firebird' ? 1 : Math.max(1, Math.min(o.batch, d === 'mssql' ? 1000 : 10_000))
  // Oracle IDENTITY: if ALWAYS, use BY DEFAULT while inserting, then restart after the largest value (START WITH LIMIT VALUE)
  const oraIdent = d === 'oracle' ? cols.filter((c) => c.autoIncrement).map((c) => {
    const m = new RegExp(`${quoteIdent(d, c.name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+\\S+\\s+GENERATED\\s+(ALWAYS|BY\\s+DEFAULT(?:\\s+ON\\s+NULL)?)\\s+AS\\s+IDENTITY`, 'i').exec(x.ddl)
    return { col: quoteIdent(d, c.name), gen: (m?.[1] ?? 'BY DEFAULT').replace(/\s+/g, ' ').toUpperCase() }
  }) : []
  let buf: string[] = []
  let size = 0
  let statements = 0
  let started = false
  const begin = async () => {
    if (started) return
    started = true
    await write(`-- ${t('데이터')}: ${x.obj.name}\n`)
    if (identity) await write(`SET IDENTITY_INSERT ${x.name} ON;\n`)
    for (const i of oraIdent) if (i.gen === 'ALWAYS') await write(`ALTER TABLE ${x.name} MODIFY (${i.col} GENERATED BY DEFAULT AS IDENTITY);\n`)
  }
  const flush = async () => {
    if (!buf.length) return
    await begin()
    await write(head + buf.join(',\n') + ';\n')
    buf = []
    size = 0
    statements++
    if (d === 'mssql' && statements % GO_EVERY === 0) await write('GO\n')
  }
  const sql = `SELECT ${cols.map((c) => quoteIdent(d, c.name)).join(', ')} FROM ${qualify(d, x.ref)}`
  const n = await s.stream(sql, () => undefined, async (list) => {
    for (const r of list) {
      const v = '(' + r.map((c, i) => cellLiteral(d, c, types[i])).join(', ') + ')'
      buf.push(v)
      size += v.length + 2
      if (buf.length >= batch || size > MAX_STATEMENT) await flush()
    }
  })
  await flush()
  if (identity && started) await write(`SET IDENTITY_INSERT ${x.name} OFF;\n`)
  if (started) for (const i of oraIdent) await write(`ALTER TABLE ${x.name} MODIFY (${i.col} GENERATED ${i.gen} AS IDENTITY (START WITH LIMIT VALUE));\n`)
  // Firebird: restart IDENTITY after the inserted numbers
  if (d === 'firebird' && started) {
    const ids = cols.filter((c) => c.autoIncrement).map((c) => firebirdRestartIdentity(x.name, quoteIdent(d, c.name)) + '^')
    if (ids.length) await write(`SET TERM ^ ;\n${ids.join('\n')}\nSET TERM ; ^\n`)
  }
  // PostgreSQL: set the sequence so numbering continues after the inserted values
  if (d === 'postgres') {
    for (const c of cols.filter((col) => col.autoIncrement)) {
      await begin()
      await write(`SELECT setval(pg_get_serial_sequence(${literal(d, x.name)}, ${literal(d, c.name)}), COALESCE(MAX(${quoteIdent(d, c.name)}), 0) + 1, false) FROM ${x.name};\n`)
    }
  }
  if (started) await write(d === 'mssql' ? 'GO\n\n' : '\n')
  return n
}

/** Runs a .sql file statement by statement; on error rolls back (open transaction) and reports the statement number and line */
export async function runSqlFile(s: Session, d: Dialect, file: string): Promise<SqlFileResult> {
  const size = fs.statSync(file).size
  if (size > MAX_SQL_FILE) throw new Error(t('SQL 파일이 너무 커요 (256MB까지)'))
  const bytes = fs.readFileSync(file)
  const text = decodeText(bytes, detectEncoding(bytes)).replace(/^﻿/, '')
  const list = splitSql(text, d)
  const t0 = performance.now()
  for (let i = 0; i < list.length; i++) {
    try {
      await s.run(list[i].text, 1)
    } catch (e) {
      await s.run(d === 'mssql' ? 'IF @@TRANCOUNT > 0 ROLLBACK' : 'ROLLBACK', 1).catch(() => undefined)
      const line = text.slice(0, list[i].from).split('\n').length
      const msg = errorMessage(e)
      throw new Error(t('{name}: {n}번째 문장({line}번째 줄)에서 멈췄어요. 앞의 {done}개는 실행됐어요(트랜잭션 안이면 되돌렸어요).\n{error}', { name: path.basename(file), n: i + 1, line, done: i, error: msg }))
    }
  }
  return { statements: list.length, ms: Math.round(performance.now() - t0) }
}

/** Runs structure-changing statements in order (design/rename/drop); on error tries a rollback and reports the statement number */
export async function runStatements(s: Session, d: Dialect, list: string[]): Promise<void> {
  // Don't wait forever if another connection holds the table
  const wait: Partial<Record<Dialect, string>> = { postgres: "SET lock_timeout = '15s'", mysql: 'SET SESSION lock_wait_timeout = 15', mssql: 'SET LOCK_TIMEOUT 15000', oracle: 'ALTER SESSION SET DDL_LOCK_TIMEOUT = 15', duckdb: '' }
  const waitSql = wait[d]
  if (waitSql) await s.exec(waitSql).catch(() => undefined)
  for (let i = 0; i < list.length; i++) {
    try {
      await s.run(list[i], 1)
    } catch (e) {
      await s.run(d === 'mssql' ? 'IF @@TRANCOUNT > 0 ROLLBACK' : 'ROLLBACK', 1).catch(() => undefined)
      const sql = list[i].length > 300 ? list[i].slice(0, 300) + '…' : list[i]
      throw new Error(t('{n}번째 문장에서 멈췄어요. 앞의 {done}개는 실행됐어요(트랜잭션 안이면 되돌렸어요).\n{sql}\n{error}', { n: i + 1, done: i, sql, error: errorMessage(e) }))
    }
  }
}
