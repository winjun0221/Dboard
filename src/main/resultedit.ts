// Editing the rows of a query result on the editor's own connection (no Electron, so tests use it directly)
import { quoteIdent } from '../shared/dialect'
import { buildChange, selectRow } from '../shared/edit'
import { features } from '../shared/features'
import { t } from '../shared/i18n'
import { normAny } from '../shared/normalize'
import { editableSelect, mapColumns, type NamePart } from '../shared/select'
import { isBin, type Cell, type ColumnInfo, type Dialect, type ResultChanges, type ResultEditDone, type ResultSource, type StatementResult, type TableKey, type TableRef } from '../shared/types'
import { isReadOnlyQuery, mask } from '../shared/sql'
import type { Live } from './conn'
import type { Session, Tx } from './drivers/base'

const str = (v: Cell | undefined) => (v === null || v === undefined ? '' : String(v))

/** Unquoted names as the DB stores them */
function stored(d: Dialect, p: NamePart): string {
  if (p.quoted) return p.text
  return d === 'postgres' ? p.text.toLowerCase() : d === 'oracle' || d === 'firebird' ? p.text.toUpperCase() : p.text
}

/** Which table the name means on this very connection (search path, USE, temp tables); null if it cannot be told */
async function resolveTable(live: Live, s: Session, parts: NamePart[]): Promise<TableRef | null> {
  const d = live.mod.dialect
  const names = parts.map((p) => stored(d, p))
  const table = names[names.length - 1]
  const one = async (sql: string, params: Cell[] = []) => (await s.query(sql, params)).rows[0]
  if (names.length > 3) return null
  switch (d) {
    case 'postgres': {
      const r = await one('SELECT current_database(), n.nspname, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = to_regclass($1)', [names.slice(-2).map((x) => quoteIdent(d, x)).join('.')])
      if (!r || (names.length === 3 && names[0] !== str(r[0]))) return null
      return { db: str(r[0]), schema: str(r[1]), table: str(r[2]) }
    }
    case 'mysql': {
      if (names.length > 2) return null
      const db = names.length === 2 ? names[0] : str((await one('SELECT DATABASE()'))?.[0])
      return db ? { db, schema: '', table } : null
    }
    case 'mssql': {
      if (table.startsWith('#') || table.startsWith('@')) throw new Error(t('임시 표의 결과는 고칠 수 없어요'))
      const db = names.length === 3 && names[0] ? names[0] : str((await one('SELECT DB_NAME()'))?.[0])
      const full = names.map((x) => (x ? quoteIdent(d, x) : '')).join('.')
      const r = await one('SELECT OBJECT_SCHEMA_NAME(OBJECT_ID(@p1), DB_ID(@p2)), OBJECT_NAME(OBJECT_ID(@p1), DB_ID(@p2))', [full, db])
      return r?.[1] ? { db, schema: str(r[0]), table: str(r[1]) } : null
    }
    case 'oracle': {
      if (names.length > 2) return null
      const schema = names.length === 2 ? names[0] : str((await one("SELECT SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') FROM DUAL"))?.[0])
      return { db: live.defaultDb, schema, table }
    }
    case 'sqlite': {
      if (names.length > 2) return null
      const dbs = names.length === 2 ? [names[0]] : (await s.query("SELECT name FROM pragma_database_list ORDER BY CASE name WHEN 'temp' THEN 0 WHEN 'main' THEN 1 ELSE 2 END, seq")).rows.map((r) => str(r[0]))
      for (const db of dbs) if (Number((await one('SELECT count(*) FROM pragma_table_xinfo(?, ?)', [table, db]))?.[0]) > 0) return { db, schema: '', table }
      return null
    }
    case 'duckdb': {
      const here = await one('SELECT current_database(), current_schema()')
      const [db, schema] = [str(here?.[0]), str(here?.[1])]
      // a.b is either schema.table or database.table
      const places = names.length === 3 ? [[names[0], names[1]]] : names.length === 2 ? [[db, names[0]], [names[0], 'main']] : [['temp', 'main'], [db, schema]]
      for (const [a, b] of places) {
        const r = await one('SELECT database_name, schema_name, table_name FROM duckdb_tables() WHERE lower(database_name) = lower($1) AND lower(schema_name) = lower($2) AND lower(table_name) = lower($3)', [a, b, table])
        if (r) return { db: str(r[0]), schema: str(r[1]), table: str(r[2]) }
      }
      return null
    }
    case 'firebird':
      return names.length === 1 ? { db: live.defaultDb, schema: '', table } : null
    default:
      return null
  }
}

async function tableColumns(live: Live, s: Session, ref: TableRef): Promise<{ cols: ColumnInfo[]; key: TableKey }> {
  const cols = await live.mod.columns(s, ref)
  if (!cols.length) throw new Error(t('표를 찾지 못했어요: {name}', { name: ref.table }))
  const pk = cols.filter((c) => c.pk).map((c) => c.name)
  if (!pk.length) throw new Error(t('{name}에 기본 키가 없어서 결과에서 바로 고칠 수 없어요', { name: ref.table }))
  return { cols, key: { kind: 'pk', columns: pk } }
}

/** Table and columns behind a result; throws the reason when it cannot be edited */
export async function resultSource(live: Live, s: Session, sql: string, resultColumns: string[]): Promise<ResultSource> {
  const d = live.mod.dialect
  if (!features(d).editRows) throw new Error(t('이 DB는 결과에서 행을 고칠 수 없어요'))
  // SQL Server runs a whole batch at once, so its results cannot be told apart
  if (d === 'mssql' && mask(sql, d).replace(/[\s;]+$/, '').includes(';')) throw new Error(t('여러 문장을 한 배치로 실행한 결과라 고칠 수 없어요. 이 SELECT에 커서를 두고 실행(Ctrl+Enter)하거나 GO로 나눠 주세요.'))
  const sel = editableSelect(sql, d)
  if (!sel) throw new Error(t('표 하나를 그대로 조회한 결과만 고칠 수 있어요 (JOIN·DISTINCT·GROUP BY·UNION·WITH 없이)'))
  const ref = await resolveTable(live, s, sel.parts)
  if (!ref) throw new Error(t('표를 찾지 못했어요: {name}', { name: sel.parts.map((p) => p.text).join('.') }))
  const { cols, key } = await tableColumns(live, s, ref)
  const map = mapColumns(sel.items, cols.map((c) => c.name), resultColumns)
  if (!map) throw new Error(t('결과의 열과 표의 열이 맞지 않아서 고칠 수 없어요'))
  const missing = key.columns.filter((k) => !map.includes(k))
  if (missing.length) throw new Error(t('기본 키 열({cols})이 결과에 있어야 고칠 수 있어요', { cols: missing.join(', ') }))
  return {
    ref,
    key: key.columns,
    columns: map.map((name, i) => {
      const c = cols.find((x) => x.name === name)
      if (!c) return null
      // A column shown twice is edited in its first place only
      const writable = !c.generated && map.indexOf(name) === i && !(d === 'mssql' && c.autoIncrement)
      return { name: c.name, type: c.type, pk: c.pk, writable, autoIncrement: c.autoIncrement }
    }),
  }
}

/** Same value? Single-precision columns may come back with other trailing digits */
function same(a: Cell, b: Cell, type: string): boolean {
  if (normAny(a) === normAny(b)) return true
  if (a === null || b === null || isBin(a) || isBin(b) || !/float|real|double/i.test(type)) return false
  return Math.fround(Number(a)) === Math.fround(Number(b))
}

export async function applyResultEdits(live: Live, s: Session, ref: TableRef, { edits, deletes, inserts }: ResultChanges): Promise<Omit<ResultEditDone, 'result'>> {
  const d = live.mod.dialect
  const old = [...edits, ...deletes]
  if (!old.length && !inserts.length) return { rows: [], committed: true }
  const { cols, key } = await tableColumns(live, s, ref)
  const info = new Map(cols.map((c) => [c.name, c]))
  const names = [...edits.map((e) => e.values), ...old.map((e) => e.before), ...inserts].flatMap((x) => Object.keys(x))
  if (names.some((n) => !info.has(n)) || edits.some((e) => !Object.keys(e.values).length)) throw new Error(t('표의 구조가 바뀌었어요. 쿼리를 다시 실행해 주세요.'))
  for (const e of old) {
    if (e.key.length !== key.columns.length) throw new Error(t('표의 구조가 바뀌었어요. 쿼리를 다시 실행해 주세요.'))
    // Shown cells hold only the first bytes, so they cannot identify a row
    if (e.key.some((v) => v !== null && isBin(v))) throw new Error(t('기본 키가 바이너리인 행은 결과에서 고칠 수 없어요'))
  }
  const read = async (tx: Tx, keyValues: Cell[], columns: string[]) => {
    const b = selectRow(d, ref, key, keyValues, columns)
    return (await tx.query(b.sql, b.params)).rows
  }
  const one = (n: number | null) => {
    if (n !== null && n !== 1) throw new Error(t('한 행만 바뀌어야 하는데 {n}행이 바뀌려고 해서 저장하지 않았어요.', { n }))
  }
  const done = await s.edit(
    async (tx) => {
      for (const e of old) {
        const names = Object.keys(e.before)
        const rows = await read(tx, e.key, names)
        if (rows.length !== 1 || names.some((n, i) => !same(rows[0][i], e.before[n], info.get(n)?.type ?? ''))) {
          throw new Error(t('조회한 뒤에 다른 곳에서 바뀐 행이 있어서 저장하지 않았어요 ({key}). 쿼리를 다시 실행한 뒤 고쳐 주세요.', { key: e.key.map(str).join(', ') }))
        }
      }
    },
    async (tx) => {
      for (const e of edits) {
        const b = buildChange(d, ref, key, { op: 'update', key: e.key, values: e.values })
        one(await tx.exec(b.sql, b.params))
      }
      for (const e of deletes) {
        const b = buildChange(d, ref, key, { op: 'delete', key: e.key })
        one(await tx.exec(b.sql, b.params))
      }
      for (const values of inserts) {
        const b = buildChange(d, ref, key, { op: 'insert', values })
        await tx.exec(b.sql, b.params)
      }
      const rows: Record<string, Cell>[] = []
      for (const e of edits) {
        const names = [...new Set([...Object.keys(e.before), ...Object.keys(e.values)])]
        const now = await read(tx, key.columns.map((k, i) => (Object.hasOwn(e.values, k) ? e.values[k] : e.key[i])), names)
        // A trigger may have moved the row; keep what was sent then
        rows.push(now.length === 1 ? Object.fromEntries(names.map((n, i) => [n, now[0][i]])) : { ...e.before, ...e.values })
      }
      return rows
    },
  )
  return { rows: done.value, committed: done.committed }
}

/** The same SELECT again, after a save that already succeeded: a failure here only means the user has to run it */
export async function rerunResult(live: Live, s: Session, sql: string, maxRows: number): Promise<StatementResult | null> {
  if (!isReadOnlyQuery(sql, live.mod.dialect) || !editableSelect(sql, live.mod.dialect)) return null
  try {
    return (await s.runManaged(sql, maxRows)).find((r) => r.columns) ?? null
  } catch {
    return null
  }
}
