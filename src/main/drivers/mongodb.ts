// MongoDB (official driver): editor takes mongosh-style db.coll.find({...}).sort({...}) and shows documents as a table (top-level field = column, nested = JSON)
// Explorer: DB, then collections/views; opening a collection shows a document table (filter is a { ... } object, header click sorts)
import { BSON, Binary, BSONRegExp, Decimal128, Double, FindCursor, Int32, Long, MongoClient, ObjectId, Timestamp, UUID, type AggregationCursor, type Collection, type Db, type Document } from 'mongodb'
import { t } from '../../shared/i18n'
import type { Cell, ColumnInfo, DataQuery, DbObject, IndexInfo, ResultColumn, StatementResult, TableRef } from '../../shared/types'
import { toHex } from '../values'
import { elapsed, readSslFiles, Session, tlsServerName, type DriverModule, type OnColumns, type OnRows, type OpenOptions, type Rows } from './base'
import { parseStatement, parseValue, type Step } from './mongo-shell'

const SYSTEM_DBS = new Set(['admin', 'config', 'local'])
/** Documents sampled to infer columns */
const SAMPLE = 100

/** BSON value to cell (nested objects and arrays become EJSON text) */
export function docCell(v: unknown, binLimit = 64): Cell {
  if (v === null || v === undefined) return null
  if (typeof v === 'string' || typeof v === 'boolean') return v
  if (typeof v === 'number') return Number.isFinite(v) ? v : String(v)
  if (typeof v === 'bigint') return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString()
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString()
  if (v instanceof ObjectId) return v.toHexString()
  if (v instanceof Long) return v.lessThanOrEqual(Number.MAX_SAFE_INTEGER) && v.greaterThanOrEqual(Number.MIN_SAFE_INTEGER) ? v.toNumber() : v.toString()
  if (v instanceof Int32 || v instanceof Double) return v.valueOf()
  if (v instanceof Decimal128) return v.toString()
  if (v instanceof UUID) return v.toHexString(true)
  if (v instanceof Binary) return { bin: toHex(v.buffer, binLimit), size: v.length() }
  if (v instanceof Timestamp) return `Timestamp(${v.t}, ${v.i})`
  if (v instanceof RegExp) return String(v)
  if (v instanceof BSONRegExp) return `/${v.pattern}/${v.options}`
  try {
    return BSON.EJSON.stringify(v as Document, { relaxed: true })
  } catch {
    return String(v)
  }
}

function bsonType(v: unknown): string {
  if (v === null || v === undefined) return 'null'
  if (typeof v === 'string') return 'string'
  if (typeof v === 'boolean') return 'bool'
  if (typeof v === 'number') return Number.isInteger(v) ? 'int' : 'double'
  if (v instanceof Date) return 'date'
  if (v instanceof ObjectId) return 'objectId'
  if (v instanceof Long) return 'long'
  if (v instanceof Int32) return 'int'
  if (v instanceof Double) return 'double'
  if (v instanceof Decimal128) return 'decimal'
  if (v instanceof UUID) return 'uuid'
  if (v instanceof Binary) return 'binData'
  if (v instanceof Timestamp) return 'timestamp'
  if (v instanceof RegExp || v instanceof BSONRegExp) return 'regex'
  if (Array.isArray(v)) return 'array'
  return 'object'
}

/** Documents to a table (columns = top-level fields in first-seen order, _id first) */
export function docTable(docs: Document[], binLimit = 64): { columns: ResultColumn[]; rows: Cell[][] } {
  const names: string[] = []
  const seen = new Set<string>()
  const types = new Map<string, string>()
  for (const d of docs)
    for (const k of Object.keys(d)) {
      if (!seen.has(k)) {
        seen.add(k)
        names.push(k)
      }
      if (!types.has(k) && d[k] !== null && d[k] !== undefined) types.set(k, bsonType(d[k]))
    }
  const i = names.indexOf('_id')
  if (i > 0) names.unshift(...names.splice(i, 1))
  return { columns: names.map((n) => ({ name: n, type: types.get(n) ?? '' })), rows: docs.map((d) => names.map((n) => docCell(d[n], binLimit))) }
}

function kvTable(o: Document): { columns: ResultColumn[]; rows: Cell[][] } {
  return { columns: [{ name: 'key', type: '' }, { name: 'value', type: '' }], rows: Object.entries(o).map(([k, v]) => [k, docCell(v)]) }
}

export class MongoSession extends Session {
  readonly dialect = 'mongodb' as const

  constructor(
    readonly client: MongoClient,
    public dbName: string,
  ) {
    super()
    client.on('topologyClosed', () => {
      this.dead = true
    })
  }

  get db(): Db {
    return this.client.db(this.dbName)
  }

  protected async runRaw(sql: string, maxRows: number): Promise<StatementResult[]> {
    const t0 = performance.now()
    const r = await this.execute(sql, maxRows)
    return [{ sql, columns: r.columns, rows: r.rows, truncated: r.truncated ?? false, affected: r.affected ?? null, ms: elapsed(t0) }]
  }

  private async execute(sql: string, maxRows: number): Promise<Result> {
    const st = parseStatement(sql)
    if (st.kind === 'use') {
      this.dbName = st.db
      return msg(t('{db} DB로 바꿨어요', { db: st.db }))
    }
    if (st.kind === 'show') {
      if (st.what === 'dbs' || st.what === 'databases') {
        const r = await this.client.db('admin').admin().listDatabases()
        return { columns: [{ name: 'name', type: 'string' }, { name: 'sizeOnDisk', type: 'long' }], rows: r.databases.map((d) => [d.name, docCell(d.sizeOnDisk ?? null)]) }
      }
      if (st.what === 'collections' || st.what === 'tables') {
        const names = (await this.db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).filter((n) => !n.startsWith('system.')).sort()
        return { columns: [{ name: 'name', type: 'string' }], rows: names.map((n) => [n]) }
      }
      throw new Error(t('show 뒤에는 dbs 또는 collections를 써 주세요'))
    }
    return runChain(this, st.steps, maxRows)
  }

  protected async queryRaw(sql: string): Promise<Rows> {
    const r = (await this.runRaw(sql, 1_000_000))[0]
    return { columns: r.columns ?? [], rows: r.rows }
  }

  protected async execRaw(sql: string): Promise<number | null> {
    return (await this.runRaw(sql, 0))[0].affected
  }

  protected async streamRaw(_sql: string, _onColumns: OnColumns, _onRows: OnRows): Promise<number> {
    throw new Error(t('이 DB에서는 쓸 수 없는 기능이에요'))
  }

  /** No good way to stop only the running operation, so close the connection (reopened next time) */
  async cancel() {
    this.dead = true
    await this.client.close(true).catch(() => undefined)
  }

  async close() {
    await this.client.close().catch(() => undefined)
  }

  async useDatabase(db: string): Promise<boolean> {
    if (db) this.dbName = db
    return true
  }

  async setSchema() {}
}

interface Result {
  columns: ResultColumn[] | null
  rows: Cell[][]
  truncated?: boolean
  affected?: number | null
}
const msg = (text: string): Result => ({ columns: [{ name: 'result', type: '' }], rows: [[text]] })

const DB_METHODS = new Set(['getSiblingDB', 'getCollection', 'getCollectionNames', 'getCollectionInfos', 'listCollections', 'runCommand', 'adminCommand', 'createCollection', 'createView', 'dropDatabase', 'stats', 'getName', 'version', 'serverStatus', 'hostInfo'])

const obj = (v: unknown, what: string): Document => {
  if (v === undefined || v === null) return {}
  if (typeof v !== 'object' || Array.isArray(v)) throw new Error(t('{what}에는 객체({ … })를 써 주세요', { what }))
  return v as Document
}
const arr = (v: unknown, what: string): Document[] => {
  if (!Array.isArray(v)) throw new Error(t('{what}에는 배열([ … ])을 써 주세요', { what }))
  return v as Document[]
}

async function runChain(s: MongoSession, steps: Step[], maxRows: number): Promise<Result> {
  let db = s.db
  let i = 0
  const callAt = (k: number) => (steps[k] && 'call' in steps[k] ? (steps[k] as { call: unknown[] }).call : null)
  const propAt = (k: number) => (steps[k] && 'prop' in steps[k] ? (steps[k] as { prop: string }).prop : null)
  for (;;) {
    const p = propAt(i)
    const a = callAt(i + 1)
    if (p && a && DB_METHODS.has(p)) {
      if (p === 'getSiblingDB') {
        db = s.client.db(String(a[0]))
        i += 2
        continue
      }
      if (p === 'getCollection') {
        i += 2
        return runCollection(db.collection(String(a[0])), steps.slice(i), maxRows)
      }
      if (steps.length > i + 2) throw new Error(t('{name}() 뒤에는 더 이을 수 없어요', { name: p }))
      return runDb(s, db, p, a)
    }
    break
  }
  // db.name.name....method(...): everything before the method is the collection name (dots allowed)
  const names: string[] = []
  while (propAt(i) && !callAt(i + 1)) names.push(propAt(i++)!)
  if (!names.length || !propAt(i)) throw new Error(t('컬렉션 이름과 메서드를 써 주세요 (예: db.users.find())'))
  return runCollection(db.collection(names.join('.')), steps.slice(i), maxRows)
}

async function runDb(s: MongoSession, db: Db, name: string, a: unknown[]): Promise<Result> {
  switch (name) {
    case 'getCollectionNames':
      return { columns: [{ name: 'name', type: 'string' }], rows: (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).filter((n) => !n.startsWith('system.')).sort().map((n) => [n]) }
    case 'getCollectionInfos':
    case 'listCollections':
      return docTable(await db.listCollections(obj(a[0], name)).toArray())
    case 'runCommand':
      return kvTable(await db.command(typeof a[0] === 'string' ? { [a[0]]: 1 } : obj(a[0], name)))
    case 'adminCommand':
      return kvTable(await s.client.db('admin').command(typeof a[0] === 'string' ? { [a[0]]: 1 } : obj(a[0], name)))
    case 'createCollection':
      await db.createCollection(String(a[0]), obj(a[1], name))
      return msg(t('컬렉션을 만들었어요: {name}', { name: String(a[0]) }))
    case 'createView':
      await db.createCollection(String(a[0]), { viewOn: String(a[1]), pipeline: arr(a[2] ?? [], name), ...obj(a[3], name) })
      return msg(t('뷰를 만들었어요: {name}', { name: String(a[0]) }))
    case 'dropDatabase':
      await db.dropDatabase()
      return msg(t('DB를 지웠어요: {name}', { name: db.databaseName }))
    case 'stats':
      return kvTable(await db.command({ dbStats: 1, ...(typeof a[0] === 'number' ? { scale: a[0] } : obj(a[0], name)) }))
    case 'getName':
      return msg(db.databaseName)
    case 'version':
      return msg(String((await db.admin().command({ buildInfo: 1 })).version))
    case 'serverStatus':
      return kvTable(await db.admin().command({ serverStatus: 1 }))
    case 'hostInfo':
      return kvTable(await db.admin().command({ hostInfo: 1 }))
  }
  throw new Error(t('모르는 메서드: {name}', { name }))
}

const CURSOR_MODS = new Set(['sort', 'limit', 'skip', 'project', 'projection', 'hint', 'collation', 'maxTimeMS', 'batchSize', 'comment', 'toArray', 'pretty', 'allowDiskUse'])

async function readCursor(cur: FindCursor | AggregationCursor, mods: Step[], maxRows: number, findLimit = 0): Promise<Result> {
  let limit = findLimit
  let count = false
  let explain = false
  for (let k = 0; k < mods.length; k += 2) {
    const p = 'prop' in mods[k] ? (mods[k] as { prop: string }).prop : ''
    const a = mods[k + 1] && 'call' in mods[k + 1] ? (mods[k + 1] as { call: unknown[] }).call : null
    if (!a) throw new Error(t('{name} 뒤에 ( )가 와야 해요', { name: p }))
    if (p === 'count' || p === 'size' || p === 'itcount') count = true
    else if (p === 'explain') explain = true
    else if (!CURSOR_MODS.has(p)) throw new Error(t('커서에서 쓸 수 없는 메서드: {name}', { name: p }))
    else if (p === 'limit') limit = Math.abs(Number(a[0]) || 0)
    else if (p === 'toArray' || p === 'pretty') continue
    else if (p === 'project' || p === 'projection') (cur as FindCursor).project(obj(a[0], p))
    else if (p === 'sort') (cur as FindCursor).sort(obj(a[0], p))
    else if (p === 'skip') (cur as FindCursor).skip(Number(a[0]) || 0)
    else if (p === 'hint') (cur as FindCursor).hint(a[0] as Document)
    else if (p === 'collation') (cur as FindCursor).collation(obj(a[0], p) as never)
    else if (p === 'maxTimeMS') cur.maxTimeMS(Number(a[0]) || 0)
    else if (p === 'batchSize') cur.batchSize(Number(a[0]) || 0)
    else if (p === 'comment') (cur as FindCursor).comment(String(a[0]))
    else if (p === 'allowDiskUse') (cur as FindCursor).allowDiskUse(a[0] !== false)
  }
  if (explain) return kvTable(await cur.explain())
  if (count) {
    let n = 0
    for await (const _ of cur) n++
    return { columns: [{ name: 'count', type: 'int' }], rows: [[n]] }
  }
  const take = limit > 0 ? Math.min(limit, maxRows + 1) : maxRows + 1
  if (cur instanceof FindCursor) cur.limit(take)
  const docs: Document[] = []
  for await (const d of cur) {
    docs.push(d)
    if (docs.length >= take) break
  }
  await cur.close()
  const truncated = docs.length > maxRows
  return { ...docTable(docs.slice(0, maxRows)), truncated }
}

const writeResult = (r: Document, affected: number): Result => ({ ...kvTable(r), affected })

async function runCollection(c: Collection, steps: Step[], maxRows: number): Promise<Result> {
  const name = 'prop' in steps[0] ? steps[0].prop : ''
  const a = steps[1] && 'call' in steps[1] ? steps[1].call : null
  if (!name || !a) throw new Error(t('컬렉션 메서드를 불러 주세요 (예: db.users.find())'))
  const rest = steps.slice(2)
  const only = () => {
    if (rest.length) throw new Error(t('{name}() 뒤에는 더 이을 수 없어요', { name }))
  }
  switch (name) {
    case 'find':
      return readCursor(c.find(obj(a[0], name), a[1] ? { projection: obj(a[1], name) } : {}), rest, maxRows)
    case 'aggregate':
      return readCursor(c.aggregate(arr(a[0] ?? [], name), obj(a[1], name)), rest, maxRows)
    case 'findOne': {
      only()
      const d = await c.findOne(obj(a[0], name), a[1] ? { projection: obj(a[1], name) } : {})
      return docTable(d ? [d] : [])
    }
    case 'countDocuments':
      only()
      return { columns: [{ name: 'count', type: 'int' }], rows: [[await c.countDocuments(obj(a[0], name), obj(a[1], name))]] }
    case 'estimatedDocumentCount':
      only()
      return { columns: [{ name: 'count', type: 'int' }], rows: [[await c.estimatedDocumentCount()]] }
    case 'count':
      only()
      return { columns: [{ name: 'count', type: 'int' }], rows: [[await c.countDocuments(obj(a[0], name))]] }
    case 'distinct':
      only()
      return { columns: [{ name: String(a[0]), type: '' }], rows: (await c.distinct(String(a[0]), obj(a[1], name))).map((v) => [docCell(v)]) }
    case 'insertOne':
    case 'insert': {
      only()
      if (Array.isArray(a[0])) {
        const r = await c.insertMany(a[0] as Document[])
        return writeResult({ acknowledged: r.acknowledged, insertedCount: r.insertedCount, insertedIds: Object.values(r.insertedIds) }, r.insertedCount)
      }
      const r = await c.insertOne(obj(a[0], name))
      return writeResult({ acknowledged: r.acknowledged, insertedId: r.insertedId }, 1)
    }
    case 'insertMany': {
      only()
      const r = await c.insertMany(arr(a[0], name), obj(a[1], name))
      return writeResult({ acknowledged: r.acknowledged, insertedCount: r.insertedCount, insertedIds: Object.values(r.insertedIds) }, r.insertedCount)
    }
    case 'updateOne':
    case 'updateMany':
    case 'replaceOne': {
      only()
      const update = Array.isArray(a[1]) ? (a[1] as Document[]) : obj(a[1], name)
      const r = name === 'replaceOne' ? await c.replaceOne(obj(a[0], name), update as Document, obj(a[2], name)) : await c[name](obj(a[0], name), update, obj(a[2], name))
      return writeResult({ acknowledged: r.acknowledged, matchedCount: r.matchedCount, modifiedCount: r.modifiedCount, upsertedId: r.upsertedId }, r.modifiedCount + r.upsertedCount)
    }
    case 'deleteOne':
    case 'deleteMany':
    case 'remove': {
      only()
      const r = name === 'deleteOne' ? await c.deleteOne(obj(a[0], name)) : await c.deleteMany(obj(a[0], name))
      return writeResult({ acknowledged: r.acknowledged, deletedCount: r.deletedCount }, r.deletedCount)
    }
    case 'findOneAndUpdate':
    case 'findOneAndReplace':
    case 'findOneAndDelete': {
      only()
      const d =
        name === 'findOneAndDelete'
          ? await c.findOneAndDelete(obj(a[0], name), obj(a[1], name))
          : name === 'findOneAndReplace'
            ? await c.findOneAndReplace(obj(a[0], name), obj(a[1], name), obj(a[2], name))
            : await c.findOneAndUpdate(obj(a[0], name), Array.isArray(a[1]) ? (a[1] as Document[]) : obj(a[1], name), obj(a[2], name))
      return { ...docTable(d ? [d] : []), affected: d ? 1 : 0 }
    }
    case 'bulkWrite': {
      only()
      const r = await c.bulkWrite(arr(a[0], name) as never, obj(a[1], name))
      return writeResult({ insertedCount: r.insertedCount, matchedCount: r.matchedCount, modifiedCount: r.modifiedCount, deletedCount: r.deletedCount, upsertedCount: r.upsertedCount }, r.insertedCount + r.modifiedCount + r.deletedCount + r.upsertedCount)
    }
    case 'createIndex':
      only()
      return msg(await c.createIndex(obj(a[0], name), obj(a[1], name)))
    case 'createIndexes':
      only()
      return msg((await c.createIndexes(arr(a[0], name).map((key) => ('key' in key ? (key as never) : { key })))).join(', '))
    case 'dropIndex':
      only()
      await c.dropIndex(a[0] as string)
      return msg(t('인덱스를 지웠어요'))
    case 'dropIndexes':
      only()
      await c.dropIndexes()
      return msg(t('인덱스를 지웠어요'))
    case 'getIndexes':
    case 'indexes':
    case 'listIndexes':
      only()
      return docTable(await c.listIndexes().toArray())
    case 'drop':
      only()
      await c.drop()
      return msg(t('컬렉션을 지웠어요: {name}', { name: c.collectionName }))
    case 'renameCollection':
      only()
      await c.rename(String(a[0]), obj(a[1], name))
      return msg(t('이름을 바꿨어요: {name}', { name: String(a[0]) }))
    case 'stats':
      only()
      return kvTable(await c.db.command({ collStats: c.collectionName }))
  }
  throw new Error(t('모르는 메서드: {name}', { name }))
}

const M = (s: Session) => s as MongoSession

async function open(o: OpenOptions): Promise<Session> {
  const c = o.config
  const secure = c.ssl !== 'off'
  const files = secure ? readSslFiles(o) : {}
  const client = new MongoClient(`mongodb://${o.endpoint.host.includes(':') ? `[${o.endpoint.host}]` : o.endpoint.host}:${o.endpoint.port}/`, {
    appName: 'DBoard',
    // Single address only (following a replica set to other members would leave the tunnel)
    directConnection: true,
    serverSelectionTimeoutMS: 15_000,
    connectTimeoutMS: 15_000,
    ...(c.user ? { auth: { username: c.user, password: o.password } } : {}),
    ...(secure
      ? { tls: true, tlsAllowInvalidCertificates: c.ssl === 'require', tlsAllowInvalidHostnames: c.ssl === 'require', ...files, ...(tlsServerName(o) ? { servername: tlsServerName(o) } : {}) }
      : {}),
  })
  try {
    await client.connect()
  } catch (e) {
    await client.close().catch(() => undefined)
    throw e
  }
  return new MongoSession(client, o.database || c.database || 'test')
}

async function sampleColumns(s: Session, ref: TableRef): Promise<ColumnInfo[]> {
  const docs = await M(s).client.db(ref.db).collection(ref.table).find({}).limit(SAMPLE).toArray()
  const t2 = docTable(docs)
  const cols = t2.columns.length ? t2.columns : [{ name: '_id', type: 'objectId' }]
  return cols.map((c) => ({ name: c.name, type: c.type, nullable: c.name !== '_id', default: null, pk: c.name === '_id', autoIncrement: false, comment: '' }))
}

async function collData(s: Session, ref: TableRef, q: DataQuery) {
  const sort: Document = {}
  for (const k of q.order) sort[k.column] = k.desc ? -1 : 1
  const cur = M(s).client.db(ref.db).collection(ref.table).find(obj(parseValue(q.filter), t('찾기 조건')))
  if (q.order.length) cur.sort(sort)
  const docs = await cur.skip(q.offset).limit(q.limit + 1).toArray()
  return { ...docTable(docs.slice(0, q.limit)), hasMore: docs.length > q.limit }
}

export const mongodbDriver: DriverModule = {
  dialect: 'mongodb',
  perDatabase: false,
  defaultDatabase: (c) => c.database || 'test',
  open,
  async version(s) {
    const b = await M(s).client.db('admin').command({ buildInfo: 1 })
    return `MongoDB ${b.version}`
  },
  async databases(s, o) {
    const cur = M(s).dbName
    let names: string[] = []
    try {
      names = (await M(s).client.db('admin').admin().listDatabases({ nameOnly: true, authorizedDatabases: true })).databases.map((d) => d.name)
    } catch {
      // Without list permission, fall back to the DB named in the connection
    }
    const all = new Set(names.filter((n) => o.showSystem || !SYSTEM_DBS.has(n)))
    if (cur) all.add(cur)
    return { databases: [...all].sort(), hasSchemas: false, defaultSchema: '' }
  },
  schemas: async () => [],
  async objects(s, db, _schema, o) {
    const list = await M(s).client.db(db).listCollections({}, { nameOnly: false }).toArray()
    return list
      .filter((c) => o.showSystem || !c.name.startsWith('system.'))
      .map((c): DbObject => ({ name: c.name, kind: c.type === 'view' ? 'view' : 'table', comment: c.type === 'timeseries' ? 'timeseries' : '' }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  },
  columns: sampleColumns,
  async indexes(s, ref) {
    const list = await M(s).client.db(ref.db).collection(ref.table).listIndexes().toArray().catch(() => [])
    return list.map((x): IndexInfo => ({ name: String(x.name), columns: Object.keys(x.key ?? {}), unique: x.unique === true, primary: x.name === '_id_' }))
  },
  async ddl(s, ref, kind) {
    const db = M(s).client.db(ref.db)
    const info = (await db.listCollections({ name: ref.table }).toArray())[0]
    if (!info) throw new Error(t('표를 찾지 못했어요: {name}', { name: ref.table }))
    const q = JSON.stringify(ref.table)
    const opts = ((info as { options?: Document }).options ?? {}) as Document
    if (kind === 'view' || info.type === 'view') {
      const { viewOn, pipeline, ...rest } = opts
      return `db.createView(${q}, ${JSON.stringify(viewOn)}, ${BSON.EJSON.stringify(pipeline ?? [], undefined, 2, { relaxed: true })}${Object.keys(rest).length ? ', ' + BSON.EJSON.stringify(rest, { relaxed: true }) : ''})`
    }
    const lines = [`db.createCollection(${q}${Object.keys(opts).length ? ', ' + BSON.EJSON.stringify(opts, undefined, 2, { relaxed: true }) : ''})`]
    for (const x of await db.collection(ref.table).listIndexes().toArray()) {
      if (x.name === '_id_') continue
      const { key, v: _v, ns: _ns, ...rest } = x
      lines.push(`db.getCollection(${q}).createIndex(${BSON.EJSON.stringify(key, { relaxed: true })}, ${BSON.EJSON.stringify(rest, { relaxed: true })})`)
    }
    return lines.join('\n')
  },
  foreignKeys: async () => [],
  async completion(s, db) {
    const out: Record<string, string[]> = {}
    for (const c of await M(s).client.db(db).listCollections({}, { nameOnly: true }).toArray()) out[c.name] = []
    return out
  },
  searchNames: async () => [],
  users: null,
  stats: null,
  sessions: null,
  extras: async () => [],
  source: async () => '',
  async design() {
    throw new Error(t('이 DB에서는 쓸 수 없는 기능이에요'))
  },
  nosql: {
    data: collData,
    count: (s, ref, filter) => M(s).client.db(ref.db).collection(ref.table).countDocuments(obj(parseValue(filter), t('찾기 조건'))),
  },
}
