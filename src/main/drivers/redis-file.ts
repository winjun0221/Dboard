// Redis keys to files and back. "Keys" files hold one { key, type, ttl, value } per line; binary parts are { base64 }
import { t } from '../../shared/i18n'
import type { CsvWriteOptions, NosqlLoaded, SameKey } from '../../shared/types'
import { errorMessage } from '../errors'
import { writeExport, writeJsonLines } from '../export'
import type { RedisSession } from './redis'
import { cell, text } from './redis-values'

type Arg = string | number | Buffer
type Reply = [Error | null, unknown][]

/** Keys with more elements than this are read in steps instead of by one command that holds up the server */
const WHOLE = 5000
const STEP = 1000
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

type Bin = string | { base64: string }
const out = (v: unknown): Bin => {
  const b = Buffer.isBuffer(v) ? v : Buffer.from(String(v ?? ''))
  try {
    return utf8.decode(b)
  } catch {
    return { base64: b.toString('base64') }
  }
}
const back = (v: unknown, what: string): Buffer => {
  if (typeof v === 'string') return Buffer.from(v)
  if (typeof v === 'number' || typeof v === 'boolean') return Buffer.from(String(v))
  const b64 = v && typeof v === 'object' ? (v as { base64?: unknown }).base64 : undefined
  if (typeof b64 === 'string') return Buffer.from(b64, 'base64')
  throw new Error(t('{what}이(가) 글이 아니에요', { what }))
}

export interface KeyEntry {
  key: Buffer
  type: string
  /** Seconds left, null = never expires */
  ttl: number | null
  /** Arguments after the key, one group per element */
  items: Arg[][]
}

const READ_ALL: Record<string, (key: Buffer) => [string, ...Arg[]]> = {
  string: (k) => ['GET', k],
  hash: (k) => ['HGETALL', k],
  list: (k) => ['LRANGE', k, 0, -1],
  set: (k) => ['SMEMBERS', k],
  zset: (k) => ['ZRANGE', k, 0, -1, 'WITHSCORES'],
  stream: (k) => ['XRANGE', k, '-', '+'],
  'ReJSON-RL': (k) => ['JSON.GET', k],
}
const LENGTH: Record<string, string> = { hash: 'HLEN', list: 'LLEN', set: 'SCARD', zset: 'ZCARD', stream: 'XLEN' }

const two = (a: unknown[]) => Array.from({ length: a.length >> 1 }, (_, i) => [a[i * 2], a[i * 2 + 1]])

/** Elements of a key in steps: hash [field, value], zset [member, score], stream [id, fields], others [value] */
export async function readKey(s: RedisSession, key: Arg, type: string, onItems: (items: unknown[][]) => Promise<void>): Promise<number> {
  let n = 0
  const give = async (items: unknown[][]) => {
    n += items.length
    if (items.length) await onItems(items)
  }
  if (type === 'hash' || type === 'set') {
    // SCAN may return an element twice while the table is resized
    const seen = new Set<string>()
    let cursor = '0'
    do {
      const [next, items] = (await s.call(type === 'hash' ? 'HSCAN' : 'SSCAN', [key, cursor, 'COUNT', STEP])) as [Buffer, Buffer[]]
      await give((type === 'hash' ? two(items) : items.map((x) => [x])).filter((x) => {
        const id = (x[0] as Buffer).toString('latin1')
        return !seen.has(id) && seen.add(id)
      }))
      cursor = next.toString()
    } while (cursor !== '0')
  } else if (type === 'list' || type === 'zset') {
    for (let i = 0; ; i += STEP) {
      const r = (await s.call(type === 'list' ? 'LRANGE' : 'ZRANGE', [key, i, i + STEP - 1, ...(type === 'zset' ? ['WITHSCORES'] : [])])) as unknown[]
      const items = type === 'zset' ? two(r) : r.map((x) => [x])
      await give(items)
      if (items.length < STEP) break
    }
  } else if (type === 'stream') {
    let from = '-'
    for (;;) {
      const r = (await s.call('XRANGE', [key, from, '+', 'COUNT', STEP])) as unknown[][]
      await give(r)
      if (r.length < STEP) break
      const [ms, seq] = text(r[r.length - 1][0]).split('-')
      from = `${ms}-${BigInt(seq) + 1n}`
    }
  } else {
    const read = READ_ALL[type]
    if (!read) throw new Error(t('이 종류의 키는 편집기에서 명령으로 봐 주세요: {type}', { type }))
    const [cmd, , ...rest] = read(Buffer.from(''))
    const v = await s.call(cmd, [key, ...rest])
    if (v !== null) await give([[v]])
  }
  return n
}

/** One key as a table: the same columns as on screen */
export async function exportKey(s: RedisSession, key: string, columns: string[], file: string, o: CsvWriteOptions): Promise<number> {
  const type = text(await s.call('TYPE', [key]))
  if (type === 'none') throw new Error(t('키가 없어요: {name}', { name: key }))
  let index = 0
  const row = (x: unknown[]) => {
    if (type === 'list') return [index++, cell(x[0], Infinity)]
    if (type === 'zset') return [cell(x[0], Infinity), scoreOf(x[1])]
    if (type === 'stream') return [cell(x[0]), streamText(x[1] as unknown[])]
    return x.map((v) => cell(v, Infinity))
  }
  return writeExport(file, { ...o, dialect: 'redis' }, (onColumns, onRows) => {
    onColumns(columns)
    return readKey(s, key, type, (items) => onRows(items.map(row)))
  })
}

const scoreOf = (v: unknown): number | string => {
  const x = text(v)
  return Number.isFinite(Number(x)) ? Number(x) : x
}
const streamText = (fields: unknown[]) => JSON.stringify(Object.fromEntries(two(fields).map(([k, v]) => [text(k), text(v)])))

/** Value in a keys file */
function valueOf(type: string, items: unknown[][]): unknown {
  switch (type) {
    case 'hash': {
      const list = items.map((x) => [out(x[0]), out(x[1])])
      return list.every((x) => typeof x[0] === 'string') ? Object.fromEntries(list as [string, Bin][]) : list
    }
    case 'zset':
      return items.map((x) => [out(x[0]), scoreOf(x[1])])
    case 'stream':
      return items.map((x) => ({ id: text(x[0]), fields: two(x[1] as unknown[]).map((f) => f.map(out)) }))
    case 'list':
    case 'set':
      return items.map((x) => out(x[0]))
    default:
      return out(items[0]?.[0])
  }
}

/** The whole reply of READ_ALL as elements */
const elements = (type: string, v: unknown): unknown[][] => (type === 'hash' || type === 'zset' ? two(v as unknown[]) : type === 'list' || type === 'set' ? (v as unknown[]).map((x) => [x]) : type === 'stream' ? (v as unknown[][]) : [[v]])

async function pipeline(s: RedisSession, cmds: [string, ...Arg[]][]): Promise<Reply> {
  if (!cmds.length) return []
  const p = s.client.pipeline()
  for (const [cmd, ...args] of cmds) p.callBuffer(cmd, ...args)
  return (await p.exec()) as Reply
}

/** Writes the keys matching a pattern; `skipped` = kinds that can't be written as text (module types) */
export async function exportKeys(s: RedisSession, pattern: string, file: string, cancelled: () => boolean = () => false): Promise<{ rows: number; skipped: number }> {
  let skipped = 0
  const rows = await writeJsonLines(file, async (onLines) => {
    const seen = new Set<string>()
    let cursor = '0'
    let n = 0
    do {
      const [next, found] = (await s.call('SCAN', [cursor, ...(pattern ? ['MATCH', pattern] : []), 'COUNT', STEP])) as [Buffer, Buffer[]]
      cursor = next.toString()
      const keys = found.filter((k) => !seen.has(k.toString('latin1')) && seen.add(k.toString('latin1')))
      for (let i = 0; i < keys.length; i += 100) {
        if (cancelled()) throw new Error(t('취소했어요'))
        const part = keys.slice(i, i + 100)
        const about = await pipeline(s, part.flatMap((k): [string, ...Arg[]][] => [['TYPE', k], ['PTTL', k]]))
        const list = part.map((key, k) => ({ key, type: text(about[k * 2][1]), ms: Number(about[k * 2 + 1][1]) })).filter((x) => {
          if (x.type !== 'none' && !READ_ALL[x.type]) skipped++
          return !!READ_ALL[x.type]
        })
        const sizes = await pipeline(s, list.map((x) => [LENGTH[x.type] ?? 'EXISTS', x.key]))
        const small = list.filter((_, k) => Number(sizes[k][1]) <= WHOLE)
        const values = new Map((await pipeline(s, small.map((x) => READ_ALL[x.type](x.key)))).map((r, k) => [small[k], r]))
        const lines: string[] = []
        for (const x of list) {
          const r = values.get(x)
          if (r?.[0]) throw r[0]
          let items = r ? (r[1] === null ? [] : elements(x.type, r[1])) : []
          if (!r) await readKey(s, x.key, x.type, async (more) => { items = items.concat(more) })
          // Expired in the meantime
          if (!items.length && x.type !== 'stream') continue
          lines.push(JSON.stringify({ key: out(x.key), type: x.type === 'ReJSON-RL' ? 'json' : x.type, ...(x.ms >= 0 ? { ttl: Math.ceil(x.ms / 1000) } : {}), value: valueOf(x.type, items) }))
        }
        n += lines.length
        if (lines.length) await onLines(lines)
      }
    } while (cursor !== '0')
    return n
  })
  return { rows, skipped }
}

const TYPES = new Set(['string', 'hash', 'list', 'set', 'zset', 'stream', 'json'])
export const isKeysFile = (v: unknown): v is unknown[] => {
  const x = Array.isArray(v) ? (v[0] as Record<string, unknown> | undefined) : undefined
  return !!x && typeof x === 'object' && Object.hasOwn(x, 'key') && Object.hasOwn(x, 'value') && TYPES.has(String(x.type))
}

const listOf = (v: unknown, what: string): unknown[] => {
  if (!Array.isArray(v)) throw new Error(t('{what}이(가) 배열이 아니에요', { what }))
  return v
}

export function parseKeys(list: unknown[]): KeyEntry[] {
  return list.map((x, i) => {
    const o = (x ?? {}) as { key?: unknown; type?: unknown; ttl?: unknown; value?: unknown }
    try {
      const type = String(o.type)
      if (!TYPES.has(type)) throw new Error(t('모르는 종류: {type}', { type }))
      const ttl = o.ttl === undefined || o.ttl === null ? null : Number(o.ttl)
      if (ttl !== null && !(Number.isInteger(ttl) && ttl >= 0)) throw new Error(t('ttl은 0 이상의 정수(초)로 써 주세요'))
      return { key: back(o.key, 'key'), type, ttl, items: itemsOf(type, o.value) }
    } catch (e) {
      throw new Error(t('{n}번째 키를 읽지 못했어요: {error}', { n: i + 1, error: errorMessage(e) }))
    }
  })
}

function itemsOf(type: string, v: unknown): Arg[][] {
  const pair = (x: unknown, what: string) => {
    const p = listOf(x, what)
    if (p.length !== 2) throw new Error(t('{what}이(가) [이름, 값] 모양이 아니에요', { what }))
    return p
  }
  switch (type) {
    case 'hash':
      return (Array.isArray(v) ? v.map((x) => pair(x, 'value')) : v && typeof v === 'object' ? Object.entries(v) : listOf(v, 'value') as [unknown, unknown][]).map(([f, x]) => [back(f, 'value'), back(x, 'value')])
    case 'zset':
      return listOf(v, 'value').map((x) => {
        const [m, score] = pair(x, 'value')
        if (!/^([+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?|[+-]?inf(inity)?)$/i.test(String(score))) throw new Error(t('점수는 숫자로 써 주세요: {v}', { v: String(score) }))
        return [String(score), back(m, 'value')]
      })
    case 'stream':
      return listOf(v, 'value').map((x) => {
        const e = (x ?? {}) as { id?: unknown; fields?: unknown }
        if (!/^\d+-\d+$/.test(String(e.id))) throw new Error(t('스트림 기록에 id가 없어요'))
        return [String(e.id), ...listOf(e.fields, 'fields').flatMap((f) => pair(f, 'fields').map((y) => back(y, 'fields')))]
      })
    case 'list':
    case 'set':
      return listOf(v, 'value').map((x) => [back(x, 'value')])
    default:
      return [[back(v, 'value')]]
  }
}

const WRITE: Record<string, string> = { string: 'SET', hash: 'HSET', list: 'RPUSH', set: 'SADD', zset: 'ZADD' }

function commands(e: KeyEntry): [string, ...Arg[]][] {
  const cmds: [string, ...Arg[]][] = []
  if (e.type === 'json') cmds.push(['JSON.SET', e.key, '$', e.items[0][0]])
  else if (e.type === 'stream') for (const x of e.items) cmds.push(['XADD', e.key, ...x])
  else for (let i = 0; i < e.items.length; i += STEP) cmds.push([WRITE[e.type], e.key, ...e.items.slice(i, i + STEP).flat()])
  if (cmds.length && e.ttl !== null) cmds.push(['EXPIRE', e.key, Math.max(1, e.ttl)])
  return cmds
}

/** Each key is written whole (MULTI); keys before a failing one stay */
export async function loadKeys(s: RedisSession, list: KeyEntry[], same: SameKey): Promise<NosqlLoaded> {
  const done: NosqlLoaded = { done: 0, skipped: 0 }
  const fail = (e: unknown, key?: Buffer) => new Error(t('키 {n}개를 넣은 뒤 멈췄어요 (이미 넣은 키는 남아 있어요).', { n: done.done }) + `\n${key ? text(key) + ': ' : ''}${errorMessage(e)}`)
  const seen = new Set<string>()
  for (let i = 0; i < list.length; i += 100) {
    const part = list.slice(i, i + 100)
    await s.exclusive(async () => {
      const there = await pipeline(s, part.map((e) => ['EXISTS', e.key]))
      const id = (e: KeyEntry) => e.key.toString('latin1')
      const taken = (e: KeyEntry, k: number) => Number(there[k][1]) > 0 || seen.has(id(e))
      // The file can hold a key twice
      const stop = same === 'stop' ? part.findIndex((e, k) => taken(e, k) || part.findIndex((x) => id(x) === id(e)) < k) : -1
      const runs: { e: KeyEntry; result: Promise<Reply | null> }[] = []
      for (const [k, e] of (stop >= 0 ? part.slice(0, stop) : part).entries()) {
        const cmds = commands(e)
        if (!cmds.length || (same === 'skip' && taken(e, k))) {
          done.skipped++
          continue
        }
        seen.add(id(e))
        const m = s.client.multi()
        if (same === 'replace') m.call('DEL', e.key)
        for (const [cmd, ...args] of cmds) m.call(cmd, ...args)
        const result = m.exec() as Promise<Reply | null>
        result.catch(() => undefined)
        runs.push({ e, result })
      }
      for (const { e, result } of runs) {
        let r: Reply | null
        try {
          r = await result
        } catch (x) {
          throw fail((x as { previousErrors?: Error[] }).previousErrors?.[0] ?? x, e.key)
        }
        const bad = r?.find((x) => x[0])
        if (bad) throw fail(bad[0], e.key)
        done.done++
      }
      if (stop >= 0) throw fail(new Error(t('이미 있는 키예요')), part[stop].key)
    })
  }
  return done
}

/** Table rows as keys: a hash per row, or one value per row */
export function rowsToKeys(rows: string[][], o: { as: 'hash' | 'string'; key: number; value: number; prefix: string }, fields: (string | null)[], skipEmpty: boolean): KeyEntry[] {
  return rows.map((row, i): KeyEntry => {
    const id = row[o.key] ?? ''
    if (!id) throw new Error(t('{n}번째 행에 키로 쓸 값이 없어서 하나도 넣지 않았어요', { n: i + 1 }))
    const key = Buffer.from(o.prefix + id)
    if (o.as === 'string') return { key, type: 'string', ttl: null, items: [[row[o.value] ?? '']] }
    const items = fields.flatMap((f, k): Arg[][] => (f && !(skipEmpty && !row[k]) ? [[f, row[k] ?? '']] : []))
    return { key, type: 'hash', ttl: null, items }
  })
}
