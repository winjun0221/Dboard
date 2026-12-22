// Schema compare: differences between two places of the same kind of DB, and the SQL that makes the target match the source. Tables are compared by design, everything else by its definition
import { designSql, objectSql } from '../shared/alter'
import { alignDesign, describeDiff, orderByParents } from '../shared/compare'
import { codeSql, dropCode, moveDesign, mssqlHeader, namesIn, normCode, type CodeKind, type CodeObject, type Home } from '../shared/comparecode'
import { qualify, quoteIdent } from '../shared/dialect'
import { splitSql } from '../shared/sql'
import { t } from '../shared/i18n'
import type { CompareItem, CompareResult, DbObject, Dialect, ExtraObject, TableDesign } from '../shared/types'
import type { DriverModule, MetaOptions, Session } from './drivers/base'
import { errorMessage } from './errors'

export interface Side {
  mod: DriverModule
  s: Session
  db: string
  schema: string
  o: MetaOptions
}

/** Extensions and DB links belong to the server (rights, passwords), so they are left out */
const KINDS: ReadonlySet<string> = new Set<CodeKind>(['function', 'procedure', 'package', 'trigger', 'event', 'synonym', 'type', 'domain', 'sequence'])
/** Needed by tables, so created first and dropped last */
const BASE: ReadonlySet<string> = new Set<CodeKind>(['type', 'domain', 'sequence'])

const low = (x: string) => x.toLowerCase()
const ref = (side: Side, table: string) => ({ db: side.db, schema: side.schema, table })

interface Code extends CodeObject {
  key: string
  error: string | null
}

async function readCode(side: Side, objects: DbObject[], extras: ExtraObject[], home: Home): Promise<Map<string, Code>> {
  const d = side.mod.dialect
  const out = new Map<string, Code>()
  const add = async (kind: CodeKind, x: ExtraObject, key: string, sql: () => Promise<string>, materialized?: boolean) => {
    const c: Code = { kind, x, key, sql: '', error: null, ...(materialized ? { materialized } : {}) }
    try {
      c.sql = (await sql()).trim()
      if (d === 'mssql' && c.sql) c.sql = mssqlHeader(c.sql, 'CREATE', `${quoteIdent(d, side.schema || 'dbo')}.${quoteIdent(d, x.name)}`)
      if (!c.sql) c.error = t('원본을 볼 수 없어요 (권한이 없거나 암호화된 개체예요)')
    } catch (e) {
      c.error = errorMessage(e)
    }
    out.set(key, c)
  }
  for (const v of objects.filter((o) => o.kind === 'view')) {
    await add('view', { kind: 'function', name: v.name, id: v.name, table: '', args: '' }, `view:${low(v.name)}`, async () => {
      const sql = await side.mod.ddl(side.s, ref(side, v.name), 'view')
      // SQLite lists the view's triggers too
      return d === 'sqlite' ? (splitSql(sql, d)[0]?.text ?? '') : sql
    }, v.materialized)
  }
  for (const x of extras) {
    if (!KINDS.has(x.kind) || x.owned === 'identity') continue
    // PostgreSQL: functions share names, triggers are named per table
    const extra = d !== 'postgres' ? '' : x.kind === 'trigger' ? low(x.table) : normCode(d, x.args, home)
    await add(x.kind as CodeKind, x, `${x.kind}:${low(x.name)}:${extra}`, () => side.mod.source(side.s, side.db, side.schema, x.kind, x.id))
  }
  return out
}

/** PostgreSQL's OR REPLACE only takes a view whose first columns stay the same */
async function viewFits(src: Side, dst: Side, name: string, old: string): Promise<boolean> {
  if (dst.mod.dialect !== 'postgres') return true
  const a = await src.mod.columns(src.s, ref(src, name))
  const b = await dst.mod.columns(dst.s, ref(dst, old))
  return b.every((c, i) => a[i]?.name === c.name && a[i]?.type === c.type)
}

export async function compareSchemas(src: Side, dst: Side): Promise<CompareResult> {
  const d: Dialect = dst.mod.dialect
  const w = { db: dst.db, schema: dst.schema }
  const byDb = d === 'mysql' || d === 'clickhouse'
  const srcHome = byDb ? src.db : src.schema
  const dstHome = byDb ? dst.db : dst.schema
  const mapSchema = (s: string) => (!s || low(s) === low(srcHome) ? dstHome : s)
  const so = await src.mod.objects(src.s, src.db, src.schema, src.o)
  const to = await dst.mod.objects(dst.s, dst.db, dst.schema, dst.o)
  const se = await src.mod.extras(src.s, src.db, src.schema)
  const te = await dst.mod.extras(dst.s, dst.db, dst.schema)
  const dstByName = new Map(to.map((x) => [low(x.name), x]))
  const srcTables = new Set(so.filter((x) => x.kind === 'table').map((x) => low(x.name)))
  const names = new Set([...so, ...to, ...se, ...te].map((x) => low(x.name)))
  const from: Home = { db: src.db, schema: src.schema, names }
  const at: Home = { db: dst.db, schema: dst.schema, names }
  // Sequences behind serial columns: made before the table, tied to it afterwards
  const serial = new Set(se.filter((x) => x.owned === 'serial').map((x) => x.name))

  const created: CompareItem[] = []
  const changed: CompareItem[] = []
  const designs = new Map<string, TableDesign>()
  const table = (name: string, status: CompareItem['status']): CompareItem => ({ key: `table:${name}`, name, kind: 'table', detail: '', status, changes: [], code: null, statements: [], warnings: [], error: null })
  for (const o of so) {
    if (o.kind === 'view') continue
    const other = dstByName.get(low(o.name))
    const item = table(o.name, 'same')
    try {
      const read = await src.mod.design(src.s, ref(src, o.name))
      const b = other?.kind === 'table' ? await dst.mod.design(dst.s, ref(dst, other.name)) : null
      const a = moveDesign(d, read, from, at, b)
      designs.set(o.name, a)
      if (!b) {
        item.status = 'source'
        item.changes = [t('대상에 없는 표')]
        const fresh: TableDesign = {
          ...a,
          columns: a.columns.map((c) => ({ ...c, orig: null })),
          // Expression indexes are dropped (cannot be rebuilt from column names); the rest are rebuilt from columns
          indexes: a.indexes.filter((i) => !i.columns.includes(t('(식)'))).map((i) => ({ ...i, sql: undefined, orig: null, ...(i.name.startsWith('sqlite_') ? { name: `uq_${a.name}_${i.columns.join('_')}` } : {}) })),
          foreignKeys: a.foreignKeys.map((f) => ({ ...f, refSchema: mapSchema(f.refSchema), orig: null })),
          checks: a.checks.map((c) => ({ ...c, orig: null })),
          pkName: '',
        }
        const r = designSql(d, w, null, fresh)
        item.statements = [...r.statements, ...a.columns.flatMap((c) => {
          const seq = /^nextval\('(?:[^']*\.)?"?([^'."]+)"?'::regclass\)$/.exec(c.default)?.[1]
          return seq && serial.has(seq) ? [`ALTER SEQUENCE ${qualify(d, { db: '', schema: dst.schema, table: seq })} OWNED BY ${qualify(d, { db: '', schema: dst.schema, table: a.name })}.${quoteIdent(d, c.name)}`] : []
        })]
        item.warnings = r.warnings
        created.push(item)
        continue
      }
      const after = alignDesign(a, b, mapSchema, d)
      item.changes = describeDiff(b, after, d)
      if (item.changes.length) {
        item.status = 'changed'
        const r = designSql(d, w, b, after)
        item.statements = r.statements
        item.warnings = r.warnings
      }
    } catch (e) {
      item.status = item.status === 'same' ? 'changed' : item.status
      item.error = errorMessage(e)
    }
    if (item.status === 'source') created.push(item)
    else changed.push(item)
  }
  // Only in target; drops are included only if selected in the UI
  const dropped = to.filter((x) => x.kind === 'table' && !srcTables.has(low(x.name))).map((x) => ({
    ...table(x.name, 'target'),
    changes: [t('원본에 없는 표')],
    statements: objectSql(d, ref(dst, x.name), 'table', 'drop'),
  }))
  // New tables: FK parents first
  const order = orderByParents(created.map((x) => x.name), (n) => (designs.get(n)?.foreignKeys ?? []).map((f) => f.refTable))
  const byName = new Map(created.map((x) => [x.name, x]))

  const a = await readCode(src, so, se, from)
  const b = await readCode(dst, to, te, at)
  const code = new Map<string, CompareItem>()
  for (const [key, x] of a) {
    const old = b.get(key) ?? null
    const seq = x.kind === 'sequence'
    const same = !!old && (seq || (!x.error && !old.error && normCode(d, x.sql, from) === normCode(d, old.sql, at)))
    const item: CompareItem = {
      key, name: x.x.name, kind: x.kind, detail: x.kind === 'trigger' ? x.x.table : x.x.args, status: !old ? 'source' : same ? 'same' : 'changed',
      changes: !old ? [t('대상에 없어요')] : same ? [] : [t('정의가 달라요')],
      code: same ? null : { source: x.sql, target: old?.sql ?? '' }, statements: [], warnings: [], error: same ? null : x.error ?? old?.error ?? null,
    }
    code.set(key, item)
    if (same || x.error) continue
    try {
      Object.assign(item, codeSql(d, x, from, at, old, x.kind !== 'view' || !old || await viewFits(src, dst, x.x.name, old.x.name)))
      // Replacing does not need the old text
      if (item.statements.length) item.error = null
    } catch (e) {
      item.error = errorMessage(e)
    }
  }
  for (const [key, x] of b) {
    if (a.has(key) || x.x.owned) continue
    code.set(key, {
      key, name: x.x.name, kind: x.kind, detail: x.kind === 'trigger' ? x.x.table : x.x.args, status: 'target', changes: [t('원본에 없어요')],
      code: { source: '', target: x.sql }, statements: [dropCode(d, at, x)], warnings: [], error: null,
    })
  }

  /** What is used comes before what uses it; triggers use the rest */
  const sorted = (side: Map<string, Code>, pick: (i: CompareItem) => boolean): CompareItem[] => {
    const keys = [...code.values()].filter(pick).map((i) => i.key)
    const named = new Map<string, string[]>()
    for (const k of keys) {
      const n = low(code.get(k)!.name)
      named.set(n, [...(named.get(n) ?? []), k])
    }
    return orderByParents(keys, (k) => [...namesIn(d, side.get(k)?.sql ?? '')].flatMap((n) => named.get(n) ?? [])).map((k) => code.get(k)!)
  }
  const late = (i: CompareItem) => i.kind === 'trigger' || i.kind === 'event'
  const here = (i: CompareItem) => i.status !== 'target'
  const gone = (test: (i: CompareItem) => boolean) => sorted(b, (i) => i.status === 'target' && test(i)).reverse()
  return {
    dialect: d,
    items: [
      ...sorted(a, (i) => here(i) && BASE.has(i.kind)),
      // Before the tables they read
      ...gone((i) => i.kind === 'view'),
      ...order.map((n) => byName.get(n)!),
      ...changed,
      ...gone(late),
      ...sorted(a, (i) => here(i) && !BASE.has(i.kind) && !late(i)),
      ...sorted(a, (i) => here(i) && late(i)),
      ...dropped,
      ...gone((i) => i.kind !== 'view' && !late(i) && !BASE.has(i.kind)),
      ...gone((i) => BASE.has(i.kind)),
    ],
  }
}
