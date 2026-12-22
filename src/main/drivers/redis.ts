// Redis (ioredis): editor = one redis-cli style command per line, result shown as a table
// Explorer = DB (db0…) → keys (SCAN, up to MAX_KEYS); opening a key shows a per-type table (hash = field/value, list = index/value …)
import Redis from 'ioredis'
import { redisDbIndex, redisDbName } from '../../shared/features'
import { t } from '../../shared/i18n'
import { redisQuote, redisTokenBytes } from '../../shared/nosql'
import type { Cell, ColumnInfo, DataQuery, DbObject, NosqlPage, ResultColumn, StatementResult, TableRef } from '../../shared/types'
import { elapsed, readSslFiles, Session, tlsServerName, type DriverModule, type OnColumns, type OnRows, type OpenOptions, type Rows } from './base'
import { changeKey, keyAction, rowIds } from './redis-edit'
import { exportKey, exportKeys } from './redis-file'
import { cell, plain, quoteValue, text } from './redis-values'

/** Keys shown in the explorer (beyond this only the first ones; use SCAN in the editor for the rest) */
export const MAX_KEYS = 5000
/** Element limit when recreating a key's source as commands */
const DDL_LIMIT = 10_000
/** Commands blocked in the editor: they put the connection into subscribe/monitor mode or change the protocol */
const BLOCKED = new Set(['SUBSCRIBE', 'PSUBSCRIBE', 'SSUBSCRIBE', 'MONITOR', 'SYNC', 'PSYNC', 'HELLO', 'RESET', 'QUIT'])

const col = (name: string, type = ''): ResultColumn => ({ name, type })

interface Table {
  columns: ResultColumn[]
  rows: Cell[][]
}

const scoreCell = (v: unknown): Cell => {
  const s = text(v)
  // inf
  return Number.isFinite(Number(s)) ? Number(s) : s
}

function pairs(arr: unknown[], names: [string, string], numeric = false): Table {
  const rows: Cell[][] = []
  for (let i = 0; i + 1 < arr.length; i += 2) rows.push([cell(arr[i]), numeric ? scoreCell(arr[i + 1]) : cell(arr[i + 1])])
  return { columns: [col(names[0]), col(names[1])], rows }
}

const streamRow = (e: unknown): Cell[] => {
  const [id, fields] = e as [unknown, unknown[]]
  const obj: Record<string, unknown> = {}
  for (let i = 0; i + 1 < (fields?.length ?? 0); i += 2) obj[text(fields[i])] = plain(fields[i + 1])
  return [cell(id), JSON.stringify(obj)]
}

export function replyTable(cmd: string, args: string[], reply: unknown): Table {
  const up = args.map((a) => a.toUpperCase())
  if (reply === null || reply === undefined) return { columns: [col('value')], rows: [[null]] }
  if (cmd === 'INFO' && Buffer.isBuffer(reply)) {
    const rows: Cell[][] = []
    let section = ''
    for (const line of reply.toString('utf8').split(/\r?\n/)) {
      if (line.startsWith('#')) section = line.slice(1).trim()
      else if (line.includes(':')) {
        const i = line.indexOf(':')
        rows.push([section, line.slice(0, i), line.slice(i + 1)])
      }
    }
    return { columns: [col('section'), col('key'), col('value')], rows }
  }
  if (!Array.isArray(reply)) return { columns: [col('value')], rows: [[cell(reply)]] }
  // SCAN family: [next cursor, items]
  if (/^(SCAN|SSCAN|HSCAN|ZSCAN)$/.test(cmd) && reply.length === 2 && Array.isArray(reply[1])) {
    const next = text(reply[0])
    const label = (name: string) => t('{name} (다음 커서 {cursor})', { name, cursor: next })
    if (cmd === 'HSCAN') return pairs(reply[1], [label('field'), 'value'])
    if (cmd === 'ZSCAN') return pairs(reply[1], [label('member'), 'score'], true)
    return { columns: [col(label(cmd === 'SCAN' ? 'key' : 'member'))], rows: reply[1].map((x) => [cell(x)]) }
  }
  if (cmd === 'HGETALL' || (cmd === 'CONFIG' && up[0] === 'GET') || (cmd === 'HRANDFIELD' && up.includes('WITHVALUES'))) return pairs(reply, ['field', 'value'])
  if (/^(ZRANGE|ZREVRANGE|ZRANGEBYSCORE|ZREVRANGEBYSCORE|ZPOPMIN|ZPOPMAX|ZRANDMEMBER|ZUNION|ZINTER|ZDIFF)$/.test(cmd) && (up.includes('WITHSCORES') || cmd === 'ZPOPMIN' || cmd === 'ZPOPMAX')) {
    if (reply.every((x) => !Array.isArray(x))) return pairs(reply, ['member', 'score'], true)
  }
  if (cmd === 'XRANGE' || cmd === 'XREVRANGE') return { columns: [col('id'), col('fields')], rows: reply.map(streamRow) }
  if (cmd === 'XREAD' || cmd === 'XREADGROUP') {
    const rows: Cell[][] = []
    for (const s of reply as [unknown, unknown[]][]) for (const e of s[1] ?? []) rows.push([cell(s[0]), ...streamRow(e)])
    return { columns: [col('stream'), col('id'), col('fields')], rows }
  }
  if (reply.some((x) => Array.isArray(x))) {
    const width = Math.max(1, ...reply.map((x) => (Array.isArray(x) ? x.length : 1)))
    const columns = [col('#'), ...Array.from({ length: width }, (_, i) => col(String(i + 1)))]
    const rows = reply.map((x, i) => {
      const r: Cell[] = [i + 1, ...(Array.isArray(x) ? x.map((y) => cell(y)) : [cell(x)])]
      while (r.length < width + 1) r.push(null)
      return r
    })
    return { columns, rows }
  }
  return { columns: [col('#'), col('value')], rows: reply.map((x, i) => [i + 1, cell(x)]) }
}

const stripComments = (s: string) => s.replace(/^\s*(#|\/\/).*$/gm, '')

export class RedisSession extends Session {
  readonly dialect = 'redis' as const
  db: number

  constructor(
    readonly client: Redis,
    db: number,
  ) {
    super()
    this.db = db
    client.on('end', () => {
      this.dead = true
    })
  }

  /** Nothing else on this connection runs in between */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    return this.lock(fn)
  }

  call(cmd: string, args: (string | Buffer | number)[] = []): Promise<unknown> {
    return this.client.callBuffer(cmd, args)
  }

  protected async runRaw(sql: string, maxRows: number): Promise<StatementResult[]> {
    const t0 = performance.now()
    const parts: StatementResult[] = []
    for (const line of stripComments(sql).split(/\r?\n/)) {
      const toks = redisTokenBytes(line).map((b) => Buffer.from(b))
      if (!toks.length) continue
      const cmd = toks[0].toString('utf8').toUpperCase()
      if (BLOCKED.has(cmd)) throw new Error(t('이 명령은 편집기에서 쓸 수 없어요: {cmd}', { cmd }))
      const args = toks.slice(1)
      const reply = await this.call(cmd, args)
      if (cmd === 'SELECT') this.db = Number(args[0]?.toString() ?? 0)
      const tb = replyTable(cmd, args.map((a) => a.toString('utf8')), reply)
      parts.push({ sql: line.trim(), columns: tb.columns, rows: tb.rows.slice(0, maxRows), truncated: tb.rows.length > maxRows, affected: null, ms: elapsed(t0) })
    }
    return parts
  }

  protected async queryRaw(sql: string): Promise<Rows> {
    const r = (await this.runRaw(sql, 1_000_000)).pop()
    return { columns: r?.columns ?? [], rows: r?.rows ?? [] }
  }

  protected async execRaw(sql: string): Promise<number | null> {
    await this.runRaw(sql, 0)
    return null
  }

  protected async streamRaw(_sql: string, _onColumns: OnColumns, _onRows: OnRows): Promise<number> {
    throw new Error(t('이 DB에서는 쓸 수 없는 기능이에요'))
  }

  /** No way to stop blocking commands (BLPOP etc.), so drop the connection (reopened next time) */
  async cancel() {
    this.dead = true
    this.client.disconnect()
  }

  async close() {
    await this.client.quit().catch(() => this.client.disconnect())
  }

  async useDatabase(db: string): Promise<boolean> {
    const n = redisDbIndex(db)
    if (n !== this.db) {
      await this.lock(() => this.call('SELECT', [n]))
      this.db = n
    }
    return true
  }

  async setSchema() {}
}

const R = (s: Session) => s as RedisSession

async function open(o: OpenOptions): Promise<Session> {
  const c = o.config
  const db = redisDbIndex(o.database || c.database)
  const tls = c.ssl !== 'off' ? { ...readSslFiles(o), servername: tlsServerName(o) ?? c.host, rejectUnauthorized: c.ssl === 'verify' } : undefined
  const client = new Redis({
    host: o.endpoint.host,
    port: o.endpoint.port,
    username: c.user || undefined,
    password: o.password || undefined,
    db,
    tls,
    connectionName: 'dboard',
    lazyConnect: true,
    connectTimeout: 15_000,
    // No auto-reconnect (next operation opens a new connection) and no queued commands
    retryStrategy: () => null,
    maxRetriesPerRequest: 0,
    enableOfflineQueue: false,
  })
  client.on('error', () => undefined)
  try {
    await client.connect()
  } catch (e) {
    client.disconnect()
    throw e
  }
  return new RedisSession(client, db)
}

async function keyType(s: Session, key: string): Promise<string> {
  return text(await R(s).call('TYPE', [key]))
}

async function scanItems(s: Session, cmd: 'HSCAN' | 'SSCAN', key: string, need: number): Promise<unknown[]> {
  const out: unknown[] = []
  let cursor = '0'
  const per = cmd === 'HSCAN' ? 2 : 1
  do {
    const [next, items] = (await R(s).call(cmd, [key, cursor, 'COUNT', 1000])) as [Buffer, unknown[]]
    out.push(...items)
    cursor = next.toString()
  } while (cursor !== '0' && out.length < need * per)
  return out
}

const TYPE_COLUMNS: Record<string, [string, string][]> = {
  string: [['value', 'string']],
  hash: [['field', 'string'], ['value', 'string']],
  list: [['index', 'integer'], ['value', 'string']],
  set: [['member', 'string']],
  zset: [['member', 'string'], ['score', 'double']],
  stream: [['id', 'string'], ['fields', 'json']],
  'ReJSON-RL': [['value', 'json']],
}

async function keyData(s: Session, ref: TableRef, q: DataQuery) {
  const key = ref.table
  const type = await keyType(s, key)
  const cols = TYPE_COLUMNS[type]
  if (type === 'none') throw new Error(t('키가 없어요: {name}', { name: key }))
  if (!cols) throw new Error(t('이 종류의 키는 편집기에서 명령으로 봐 주세요: {type}', { type }))
  const columns = cols.map(([n, ty]) => col(n, ty))
  const { offset, limit } = q
  const need = offset + limit + 1
  const page = <T>(items: T[]) => items.slice(offset, need)
  const two = (a: unknown[]) => Array.from({ length: a.length >> 1 }, (_, i) => [a[i * 2], a[i * 2 + 1]] as const)
  let rows: { cells: Cell[]; id: string }[] = []
  if (type === 'string' || type === 'ReJSON-RL') {
    const v = await R(s).call(type === 'string' ? 'GET' : 'JSON.GET', [key])
    rows = page([{ cells: [cell(v)], id: rowIds.value(v) }])
  } else if (type === 'list') rows = ((await R(s).call('LRANGE', [key, offset, offset + limit])) as unknown[]).map((v, i) => ({ cells: [offset + i, cell(v)], id: rowIds.list(offset + i, v) }))
  else if (type === 'zset') rows = two((await R(s).call('ZRANGE', [key, offset, offset + limit, 'WITHSCORES'])) as unknown[]).map(([m, v]) => ({ cells: [cell(m), scoreCell(v)], id: rowIds.zset(m, v) }))
  else if (type === 'hash') rows = page(two(await scanItems(s, 'HSCAN', key, need))).map(([f, v]) => ({ cells: [cell(f), cell(v)], id: rowIds.hash(f, v) }))
  else if (type === 'set') rows = page(await scanItems(s, 'SSCAN', key, need)).map((v) => ({ cells: [cell(v)], id: rowIds.set(v) }))
  else if (type === 'stream') rows = page((await R(s).call('XRANGE', [key, '-', '+', 'COUNT', need])) as unknown[]).map((e) => ({ cells: streamRow(e), id: rowIds.stream((e as unknown[])[0]) }))
  const ttl = Number(await R(s).call('TTL', [key]))
  const shown = rows.slice(0, limit)
  const nosql: NosqlPage = { ids: shown.map((r) => r.id), keyType: type, ttl: ttl < 0 ? null : ttl }
  return { columns, rows: shown.map((r) => r.cells), hasMore: rows.length > limit, nosql }
}

async function keyCount(s: Session, ref: TableRef): Promise<number> {
  const type = await keyType(s, ref.table)
  const cmd = ({ hash: 'HLEN', list: 'LLEN', set: 'SCARD', zset: 'ZCARD', stream: 'XLEN' } as Record<string, string>)[type]
  return cmd ? Number(await R(s).call(cmd, [ref.table])) : type === 'none' ? 0 : 1
}

async function keyDdl(s: Session, ref: TableRef): Promise<string> {
  const key = ref.table
  const k = redisQuote(key)
  const type = await keyType(s, key)
  const lines: string[] = [`# ${t('종류')}: ${type}`]
  const add = (cmd: string, items: string[], per: number) => {
    for (let i = 0; i < items.length; i += 100 * per) lines.push(`${cmd} ${k} ${items.slice(i, i + 100 * per).join(' ')}`)
  }
  let total = 0
  if (type === 'string') lines.push(`SET ${k} ${quoteValue(await R(s).call('GET', [key]))}`)
  else if (type === 'hash') {
    const items = (await scanItems(s, 'HSCAN', key, DDL_LIMIT)).slice(0, DDL_LIMIT * 2)
    add('HSET', items.map(quoteValue), 2)
    total = Number(await R(s).call('HLEN', [key]))
  } else if (type === 'list') {
    add('RPUSH', ((await R(s).call('LRANGE', [key, 0, DDL_LIMIT - 1])) as unknown[]).map(quoteValue), 1)
    total = Number(await R(s).call('LLEN', [key]))
  } else if (type === 'set') {
    add('SADD', (await scanItems(s, 'SSCAN', key, DDL_LIMIT)).slice(0, DDL_LIMIT).map(quoteValue), 1)
    total = Number(await R(s).call('SCARD', [key]))
  } else if (type === 'zset') {
    const r = (await R(s).call('ZRANGE', [key, 0, DDL_LIMIT - 1, 'WITHSCORES'])) as unknown[]
    const items: string[] = []
    for (let i = 0; i + 1 < r.length; i += 2) items.push(text(r[i + 1]), quoteValue(r[i]))
    add('ZADD', items, 2)
    total = Number(await R(s).call('ZCARD', [key]))
  } else if (type === 'stream') {
    for (const e of (await R(s).call('XRANGE', [key, '-', '+', 'COUNT', DDL_LIMIT])) as [Buffer, unknown[]][]) lines.push(`XADD ${k} ${text(e[0])} ${e[1].map(quoteValue).join(' ')}`)
    total = Number(await R(s).call('XLEN', [key]))
  } else if (type === 'ReJSON-RL') lines.push(`JSON.SET ${k} $ ${quoteValue(await R(s).call('JSON.GET', [key]))}`)
  else lines.push(`# ${t('이 종류는 명령으로 다시 만들 수 없어요')}`)
  if (total > DDL_LIMIT) lines.splice(1, 0, `# ${t('원소 {total}개 중 앞 {n}개만', { total, n: DDL_LIMIT })}`)
  const ttl = Number(await R(s).call('TTL', [key]))
  if (ttl > 0) lines.push(`EXPIRE ${k} ${ttl}`)
  return lines.join('\n')
}

export const redisDriver: DriverModule = {
  dialect: 'redis',
  // One connection per DB (SELECT changes the whole connection, so explorer tasks must not mix)
  perDatabase: true,
  defaultDatabase: (c) => redisDbName(c.database),
  open,
  async version(s) {
    const info = text(await R(s).call('INFO', ['server']))
    const v = /^(valkey_version|redis_version):(.+)$/m.exec(info)
    return v ? `${v[1].startsWith('valkey') ? 'Valkey' : 'Redis'} ${v[2].trim()}` : 'Redis'
  },
  async databases(s) {
    let n = 0
    try {
      const r = (await R(s).call('CONFIG', ['GET', 'databases'])) as unknown[]
      n = Number(text(r[1]))
    } catch {
      // Managed servers may block CONFIG: list only DBs that have keys
    }
    const names = new Set<number>([0, R(s).db])
    if (n > 0) for (let i = 0; i < Math.min(n, 256); i++) names.add(i)
    else for (const m of text(await R(s).call('INFO', ['keyspace'])).matchAll(/^db(\d+):/gm)) names.add(Number(m[1]))
    return { databases: [...names].sort((a, b) => a - b).map((i) => `db${i}`), hasSchemas: false, defaultSchema: '' }
  },
  schemas: async () => [],
  async objects(s) {
    const keys: string[] = []
    let cursor = '0'
    do {
      const [next, items] = (await R(s).call('SCAN', [cursor, 'COUNT', 1000])) as [Buffer, Buffer[]]
      for (const k of items) keys.push(k.toString('utf8'))
      cursor = next.toString()
    } while (cursor !== '0' && keys.length < MAX_KEYS)
    const list = keys.slice(0, MAX_KEYS).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    const types = list.length ? ((await R(s).client.pipeline(list.map((k) => ['type', k])).exec()) ?? []) : []
    return list.map((name, i): DbObject => ({ name, kind: 'table', comment: String(types[i]?.[1] ?? '') }))
  },
  async columns(s, ref) {
    const type = await keyType(s, ref.table)
    return (TYPE_COLUMNS[type] ?? []).map(([name, type2], i): ColumnInfo => ({ name, type: type2, nullable: false, default: null, pk: i === 0 && type !== 'string' && type !== 'ReJSON-RL', autoIncrement: false, comment: '' }))
  },
  indexes: async () => [],
  ddl: (s, ref) => keyDdl(s, ref),
  foreignKeys: async () => [],
  completion: async () => ({}),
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
    data: keyData,
    count: (s, ref) => keyCount(s, ref),
    change: (s, ref, changes, dry) => changeKey(R(s), ref.table, changes, dry),
    action: (s, ref, action, dry) => keyAction(R(s), ref.table, action, dry),
    export: async (s, ref, _filter, _order, file, o) => exportKey(R(s), ref.table, (TYPE_COLUMNS[await keyType(s, ref.table)] ?? []).map((c) => c[0]), file, o),
    exportKeys: (s, pattern, file, cancelled) => exportKeys(R(s), pattern, file, cancelled),
  },
}
