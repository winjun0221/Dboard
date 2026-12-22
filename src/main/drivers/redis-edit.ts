// Editing Redis keys: WATCH, read again and compare, then MULTI … EXEC, so nothing is saved if the key changed elsewhere
import { createHash, randomBytes } from 'node:crypto'
import { t } from '../../shared/i18n'
import { REDIS_NEW_TYPES, type NosqlAction, type NosqlChange, type NosqlDone } from '../../shared/types'
import type { RedisSession } from './redis'
import { quoteValue, text } from './redis-values'

type Arg = string | number | Buffer
type Cmd = [string, ...Arg[]]

/** Longest command shown in the preview */
const MAX_TEXT = 100_000

const buf = (v: unknown) => (Buffer.isBuffer(v) ? v : Buffer.from(String(v ?? '')))
const digest = (v: unknown) => createHash('sha1').update(buf(v)).digest('base64').slice(0, 16)
const b64 = (v: unknown) => buf(v).toString('base64')

/** Row ids: how to find the element again, plus a digest of what the grid showed */
export const rowIds = {
  value: (v: unknown) => digest(v),
  hash: (field: unknown, v: unknown) => `${b64(field)} ${digest(v)}`,
  list: (index: number, v: unknown) => `${index} ${digest(v)}`,
  set: (member: unknown) => b64(member),
  zset: (member: unknown, score: unknown) => `${b64(member)} ${text(score)}`,
  stream: (id: unknown) => text(id),
}

const changed = () => new Error(t('조회한 뒤에 다른 곳에서 바뀐 값이 있어서 아무것도 저장하지 않았어요. 새로고침한 뒤 다시 고쳐 주세요.'))
const bad = () => new Error(t('잘못된 요청'))
const taken = (name: Buffer) => new Error(t('이미 있는 이름이라 덮어쓰지 않았어요: {name}', { name: text(name) }))

const cmdText = ([cmd, ...args]: Cmd) => {
  const s = [cmd, ...args.map(quoteValue)].join(' ')
  return s.length > MAX_TEXT ? s.slice(0, MAX_TEXT) + ' …' : s
}

function score(v: string): string {
  const s = v.trim()
  if (!/^([+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?|[+-]?inf(inity)?)$/i.test(s)) throw new Error(t('점수는 숫자로 써 주세요: {v}', { v }))
  return s
}

function json(v: string): string {
  try {
    JSON.parse(v)
  } catch (e) {
    throw new Error(t('JSON 형식이 아니에요: {error}', { error: (e as Error).message }))
  }
  return v
}

/** { field: value } text as XADD arguments */
function streamFields(v: string): string[] {
  const o = JSON.parse(json(v)) as unknown
  const list = typeof o === 'object' && o !== null && !Array.isArray(o) ? Object.entries(o) : []
  if (!list.length) throw new Error(t('스트림 내용은 { "필드": "값" } 모양으로 하나 이상 써 주세요'))
  return list.flatMap(([k, x]) => [k, typeof x === 'string' ? x : JSON.stringify(x)])
}

async function exec(s: RedisSession, cmds: Cmd[]) {
  const m = s.client.multi()
  for (const [cmd, ...args] of cmds) m.call(cmd, ...args)
  let r: [Error | null, unknown][] | null
  try {
    r = await m.exec()
  } catch (e) {
    // EXECABORT itself doesn't say which command was refused
    throw (e as { previousErrors?: Error[] }).previousErrors?.[0] ?? e
  }
  if (!r) throw changed()
  const failed = r.findIndex((x) => x[0])
  if (failed >= 0) throw new Error(t('{cmd} 명령이 실패했어요: {error} (Redis는 되돌리기가 없어서 앞의 명령은 이미 저장됐어요)', { cmd: cmds[failed][0], error: r[failed][0]!.message }))
}

/** Builds commands from what the key holds now, and runs them only if it still does */
function watched(s: RedisSession, keys: string[], dry: boolean, plan: () => Promise<Cmd[]>): Promise<string[]> {
  return s.exclusive(async () => {
    if (dry) return (await plan()).map(cmdText)
    await s.call('WATCH', keys)
    let cmds: Cmd[]
    try {
      cmds = await plan()
    } catch (e) {
      await s.call('UNWATCH').catch(() => undefined)
      throw e
    }
    await exec(s, cmds)
    return cmds.map(cmdText)
  })
}

/** SET that keeps the remaining time */
async function setKeepingTtl(s: RedisSession, key: string, value: string): Promise<Cmd> {
  const ms = Number(await s.call('PTTL', [key]))
  if (ms < 0) return ['SET', key, value]
  const info = await s.call('INFO', ['server']).then(text, () => '')
  // KEEPTTL came with Redis 6
  return Number(/^redis_version:(\d+)/m.exec(info)?.[1] ?? 6) >= 6 ? ['SET', key, value, 'KEEPTTL'] : ['SET', key, value, 'PX', ms]
}

export async function changeKey(s: RedisSession, key: string, changes: NosqlChange[], dry: boolean): Promise<NosqlDone> {
  const commands = await watched(s, [key], dry, async () => {
    const type = text(await s.call('TYPE', [key]))
    const plan = PLANS[type]
    if (type === 'none') throw changed()
    if (!plan) throw new Error(t('이 종류의 키는 표에서 고칠 수 없어요: {type}', { type }))
    const cmds = await plan(s, key, changes)
    if (!cmds.length) throw bad()
    return cmds
  })
  return { commands, done: dry ? 0 : changes.length, error: null }
}

type Update = Extract<NosqlChange, { op: 'update' }>
const next = (c: Update, name: string): string | undefined => {
  const v = Object.hasOwn(c.values, name) ? c.values[name] : undefined
  if (v && v.as !== 'text') throw bad()
  return v?.text
}
const given = (values: Record<string, string>, name: string) => (Object.hasOwn(values, name) ? values[name] : '')
const parts = (id: string): [Buffer, string] => {
  const i = id.indexOf(' ')
  return i < 0 ? [Buffer.from(id, 'base64'), ''] : [Buffer.from(id.slice(0, i), 'base64'), id.slice(i + 1)]
}

/** Refuses names that exist already or are added twice */
function newNames(exists: (name: Buffer) => Promise<boolean>) {
  const added = new Set<string>()
  return async (v: string) => {
    const name = Buffer.from(v)
    if (added.has(v) || (await exists(name))) throw taken(name)
    added.add(v)
    return name
  }
}

/** Additions come before removals: a key left without elements would disappear along with its expiry */
const PLANS: Record<string, (s: RedisSession, key: string, changes: NosqlChange[]) => Promise<Cmd[]>> = {
  async string(s, key, changes) {
    const c = changes[0]
    const value = changes.length === 1 && c.op === 'update' ? next(c, 'value') : undefined
    if (value === undefined || c.op !== 'update') throw bad()
    if (digest(await s.call('GET', [key])) !== c.id) throw changed()
    return [await setKeepingTtl(s, key, value)]
  },
  async 'ReJSON-RL'(s, key, changes) {
    const c = changes[0]
    const value = changes.length === 1 && c.op === 'update' ? next(c, 'value') : undefined
    if (value === undefined || c.op !== 'update') throw bad()
    if (digest(await s.call('JSON.GET', [key])) !== c.id) throw changed()
    return [['JSON.SET', key, '$', json(value)]]
  },
  async hash(s, key, changes) {
    const put: Cmd[] = []
    const del: Buffer[] = []
    const fresh = newNames(async (f) => Number(await s.call('HEXISTS', [key, f])) === 1)
    for (const c of changes) {
      if (c.op === 'insert') {
        put.push(['HSET', key, await fresh(given(c.values, 'field')), given(c.values, 'value')])
        continue
      }
      const [field, seen] = parts(c.id)
      const now = await s.call('HGET', [key, field])
      if (now === null || digest(now) !== seen) throw changed()
      if (c.op === 'delete') {
        del.push(field)
        continue
      }
      const renamed = next(c, 'field')
      const name = renamed === undefined || field.equals(Buffer.from(renamed)) ? field : await fresh(renamed)
      put.push(['HSET', key, name, next(c, 'value') ?? buf(now)])
      if (name !== field) del.push(field)
      // HSET clears the field's own expiry (Redis 7.4+; older servers don't know the command)
      const [until] = (await s.call('HPEXPIRETIME', [key, 'FIELDS', 1, field]).catch(() => [])) as unknown[]
      if (Number(until ?? -1) > 0) put.push(['HPEXPIREAT', key, Number(until), 'FIELDS', 1, name])
    }
    return del.length ? [...put, ['HDEL', key, ...del]] : put
  },
  async list(s, key, changes) {
    const set: Cmd[] = []
    const add: string[] = []
    const marks: Cmd[] = []
    // LREM removes by value, so rows to delete first get a value nothing else has
    const mark = `__dboard_deleted_${randomBytes(8).toString('hex')}`
    for (const c of changes) {
      if (c.op === 'insert') {
        add.push(given(c.values, 'value'))
        continue
      }
      const [index, seen] = c.id.split(' ')
      if (!/^\d+$/.test(index)) throw bad()
      const now = await s.call('LINDEX', [key, index])
      if (now === null || digest(now) !== seen) throw changed()
      if (c.op === 'delete') marks.push(['LSET', key, index, mark])
      else {
        const value = next(c, 'value')
        if (value === undefined) throw bad()
        set.push(['LSET', key, index, value])
      }
    }
    return [...set, ...(add.length ? [['RPUSH', key, ...add] as Cmd] : []), ...marks, ...(marks.length ? [['LREM', key, 0, mark] as Cmd] : [])]
  },
  async set(s, key, changes) {
    const add: Buffer[] = []
    const del: Buffer[] = []
    const has = async (m: Buffer) => Number(await s.call('SISMEMBER', [key, m])) === 1
    const fresh = newNames(has)
    for (const c of changes) {
      if (c.op === 'insert') {
        add.push(await fresh(given(c.values, 'member')))
        continue
      }
      const [member] = parts(c.id)
      if (!(await has(member))) throw changed()
      if (c.op === 'update') {
        const v = next(c, 'member')
        if (v === undefined) throw bad()
        add.push(await fresh(v))
      }
      del.push(member)
    }
    return [...(add.length ? [['SADD', key, ...add] as Cmd] : []), ...(del.length ? [['SREM', key, ...del] as Cmd] : [])]
  },
  async zset(s, key, changes) {
    const add: Arg[] = []
    const del: Buffer[] = []
    const scoreOf = async (m: Buffer) => s.call('ZSCORE', [key, m])
    const fresh = newNames(async (m) => (await scoreOf(m)) !== null)
    for (const c of changes) {
      if (c.op === 'insert') {
        add.push(score(given(c.values, 'score')), await fresh(given(c.values, 'member')))
        continue
      }
      const [member, seen] = parts(c.id)
      const now = await scoreOf(member)
      if (now === null || text(now) !== seen) throw changed()
      if (c.op === 'delete') {
        del.push(member)
        continue
      }
      const renamed = next(c, 'member')
      const name = renamed === undefined || member.equals(Buffer.from(renamed)) ? member : await fresh(renamed)
      const v = next(c, 'score')
      add.push(v === undefined ? seen : score(v), name)
      if (name !== member) del.push(member)
    }
    return [...(add.length ? [['ZADD', key, ...add] as Cmd] : []), ...(del.length ? [['ZREM', key, ...del] as Cmd] : [])]
  },
  async stream(s, key, changes) {
    const add: Cmd[] = []
    const del: string[] = []
    for (const c of changes) {
      if (c.op === 'insert') add.push(['XADD', key, given(c.values, 'id').trim() || '*', ...streamFields(given(c.values, 'fields'))])
      else if (c.op === 'delete') {
        if (!((await s.call('XRANGE', [key, c.id, c.id])) as unknown[]).length) throw changed()
        del.push(c.id)
      } else throw new Error(t('스트림에 들어간 기록은 고칠 수 없어요. 지우고 새로 넣어 주세요.'))
    }
    return del.length ? [...add, ['XDEL', key, ...del]] : add
  },
}

export function keyAction(s: RedisSession, key: string, a: NosqlAction, dry: boolean): Promise<string[]> {
  const exists = async (k: string) => text(await s.call('TYPE', [k])) !== 'none'
  return watched(s, a.kind === 'rename' ? [key, a.name] : [key], dry, async (): Promise<Cmd[]> => {
    if (a.kind === 'create') {
      if (await exists(key)) throw taken(Buffer.from(key))
      return [createKey(key, a), ...(a.seconds ? [['EXPIRE', key, a.seconds] as Cmd] : [])]
    }
    if (!(await exists(key))) throw new Error(t('키가 없어요: {name}', { name: key }))
    switch (a.kind) {
      case 'drop':
        return [['DEL', key]]
      case 'rename':
        if (await exists(a.name)) throw taken(Buffer.from(a.name))
        return [['RENAMENX', key, a.name]]
      case 'expire':
        return [a.seconds === null ? ['PERSIST', key] : ['EXPIRE', key, a.seconds]]
      default:
        throw new Error(t('이 DB에서는 쓸 수 없는 기능이에요'))
    }
  })
}

function createKey(key: string, a: Extract<NosqlAction, { kind: 'create' }>): Cmd {
  const value = a.value ?? ''
  const field = a.field ?? ''
  if (!a.type || !REDIS_NEW_TYPES.includes(a.type)) throw bad()
  switch (a.type) {
    case 'string':
      return ['SET', key, value]
    case 'hash':
      return ['HSET', key, field, value]
    case 'list':
      return ['RPUSH', key, value]
    case 'set':
      return ['SADD', key, value]
    case 'zset':
      return ['ZADD', key, score(value), field]
    case 'stream':
      return ['XADD', key, '*', field, value]
    case 'ReJSON-RL':
      return ['JSON.SET', key, '$', json(value)]
  }
}
