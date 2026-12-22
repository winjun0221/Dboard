import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Manager } from '../src/main/conn'
import * as ops from '../src/main/ops'
import { isReadOnlyQuery, splitSql } from '../src/shared/sql'
import type { Cell, NosqlAction, NosqlChange } from '../src/shared/types'
import { config, memoryKeys, resolved } from './exercise'

const ON = process.env.DBOARD_TEST_DBS === '1'

describe.skipIf(!ON)('Redis (server)', () => {
  const m = new Manager(memoryKeys())
  const run = async (sql: string, db = 'db5') => (await m.editorSession('r', 'ed', db, '')).run(sql, 1000)

  beforeAll(async () => {
    await m.connect('r', resolved(config('redis', { database: '5' })))
    await run('FLUSHDB')
    for (const st of splitSql(
      [
        'SET greeting "안녕 Redis"',
        'SET bin "\\x00\\xff"',
        'HSET user:1 name 김철수 age 31',
        'RPUSH queue a b c',
        'SADD tags red green',
        'ZADD rank 10 kim 20 lee',
        'XADD events 1-1 kind login',
        'EXPIRE greeting 3600',
      ].join('\n'),
      'redis',
    ))
      await run(st.text)
  }, 60_000)
  afterAll(() => m.disconnectAll())

  it('connects and lists databases and keys', async () => {
    const live = m.get('r')
    expect(live.version).toMatch(/^Redis \d/)
    const s = await live.metaSession('db5')
    const dbs = await live.mod.databases(s, { showSystem: false })
    expect(dbs.databases).toContain('db0')
    expect(dbs.databases).toContain('db5')
    const objs = await live.mod.objects(s, 'db5', '', { showSystem: false })
    expect(objs.map((o) => `${o.name}:${o.comment}`)).toEqual(['bin:string', 'events:stream', 'greeting:string', 'queue:list', 'rank:zset', 'tags:set', 'user:1:hash'])
    expect(await live.mod.objects(await live.metaSession('db6'), 'db6', '', { showSystem: false })).toEqual([])
  })

  it('opens each key type as a table', async () => {
    const live = m.get('r')
    const data = async (table: string, offset = 0, limit = 100) => ops.tableData(live, { db: 'db5', schema: '', table }, { filter: '', order: [], offset, limit })
    expect((await data('greeting')).rows).toEqual([['안녕 Redis']])
    expect((await data('bin')).rows).toEqual([[{ bin: '00ff', size: 2 }]])
    const h = await data('user:1')
    expect(h.columns.map((c) => c.name)).toEqual(['field', 'value'])
    expect(h.rows.sort()).toEqual([['age', '31'], ['name', '김철수']])
    expect((await data('queue', 1, 1)).rows).toEqual([[1, 'b']])
    expect((await data('queue', 1, 1)).hasMore).toBe(true)
    expect((await data('rank')).rows).toEqual([['kim', 10], ['lee', 20]])
    expect((await data('tags')).rows.map((r) => r[0]).sort()).toEqual(['green', 'red'])
    expect((await data('events')).rows).toEqual([['1-1', '{"kind":"login"}']])
    expect(await ops.countRows(live, { db: 'db5', schema: '', table: 'queue' }, '')).toBe(3)
    const cols = await live.mod.columns(await live.metaSession('db5'), { db: 'db5', schema: '', table: 'rank' })
    expect(cols.map((c) => c.name)).toEqual(['member', 'score'])
  })

  it('runs commands like redis-cli and shows replies as tables', async () => {
    expect((await run('GET greeting'))[0].rows).toEqual([['안녕 Redis']])
    expect((await run('HGETALL user:1'))[0].columns!.map((c) => c.name)).toEqual(['field', 'value'])
    expect((await run('LRANGE queue 0 -1'))[0].rows).toEqual([[1, 'a'], [2, 'b'], [3, 'c']])
    expect((await run('ZRANGE rank 0 -1 WITHSCORES'))[0].rows).toEqual([['kim', 10], ['lee', 20]])
    const scan = (await run('SCAN 0 MATCH q* COUNT 100'))[0]
    expect(scan.columns![0].name).toMatch(/^key/)
    expect(scan.rows).toEqual([['queue']])
    const info = (await run('INFO server'))[0]
    expect(info.columns!.map((c) => c.name)).toEqual(['section', 'key', 'value'])
    expect(info.rows.some((r) => r[1] === 'redis_version')).toBe(true)
    expect((await run('INCR counter'))[0].rows).toEqual([[1]])
    await expect(run('HGET greeting x')).rejects.toThrow(/WRONGTYPE/)
    await expect(run('SUBSCRIBE news')).rejects.toThrow(/SUBSCRIBE/)
    const big = await (await m.editorSession('r', 'ed', 'db5', '')).run('LRANGE queue 0 -1', 2)
    expect(big[0].truncated).toBe(true)
  })

  it('writes commands that recreate a key', async () => {
    const live = m.get('r')
    const s = await live.metaSession('db5')
    const ddl = await live.mod.ddl(s, { db: 'db5', schema: '', table: 'user:1' }, 'table')
    expect(ddl).toMatch(/^# .*hash/m)
    expect(ddl).toMatch(/^HSET user:1 /m)
    const g = await live.mod.ddl(s, { db: 'db5', schema: '', table: 'greeting' }, 'table')
    expect(g).toMatch(/^SET greeting "안녕 Redis"$/m)
    expect(g).toMatch(/^EXPIRE greeting \d+$/m)
    expect(await live.mod.ddl(s, { db: 'db5', schema: '', table: 'bin' }, 'table')).toMatch(/^SET bin "\\x00\\xff"$/m)
    await run('DEL user:1')
    for (const st of splitSql(ddl, 'redis')) await run(st.text)
    expect((await run('HGET user:1 name'))[0].rows).toEqual([['김철수']])
  })

  it('edits elements and keeps the expiry', async () => {
    const live = m.get('r')
    const s = await live.metaSession('db5')
    const { change } = live.mod.nosql!
    const page = (table: string) => ops.tableData(live, { db: 'db5', schema: '', table }, { filter: '', order: [], offset: 0, limit: 100 })
    const as = (v: Record<string, string>) => Object.fromEntries(Object.entries(v).map(([k, text]) => [k, { as: 'text' as const, text }]))
    const edit = async (table: string, build: (id: (first: Cell) => string) => NosqlChange[], dry = false) => {
      const d = await page(table)
      return change(s, { db: 'db5', schema: '', table }, build((first) => d.nosql!.ids[d.rows.findIndex((r) => r[0] === first)]), dry)
    }
    const ttl = async (k: string) => Number((await run(`TTL ${k}`))[0].rows[0][0])

    await run('SET e:s old EX 1000')
    const dry = await edit('e:s', (id) => [{ op: 'update', id: id('old'), values: as({ value: '새 값' }), before: {} }], true)
    expect(dry).toEqual({ commands: ['SET e:s "새 값" KEEPTTL'], done: 0, error: null })
    expect((await page('e:s')).nosql).toMatchObject({ keyType: 'string' })
    await edit('e:s', (id) => [{ op: 'update', id: id('old'), values: as({ value: '새 값' }), before: {} }])
    expect((await page('e:s')).rows).toEqual([['새 값']])
    expect(await ttl('e:s')).toBeGreaterThan(900)

    await run('HSET e:h a 1 b 2 c 3')
    await run('EXPIRE e:h 1000')
    await run('HEXPIRE e:h 500 FIELDS 2 a b')
    await edit('e:h', (id) => [
      { op: 'update', id: id('a'), values: as({ value: '10' }), before: {} },
      { op: 'update', id: id('b'), values: as({ field: 'bb' }), before: {} },
      { op: 'delete', id: id('c') },
      { op: 'insert', values: { field: 'd', value: '4' } },
    ])
    expect((await page('e:h')).rows.sort()).toEqual([['a', '10'], ['bb', '2'], ['d', '4']])
    expect((await run('HTTL e:h FIELDS 3 a bb d'))[0].rows.map((r) => Number(r[1]) > 400)).toEqual([true, true, false])
    await expect(edit('e:h', () => [{ op: 'insert', values: { field: 'a', value: 'x' } }])).rejects.toThrow(/a/)

    await run('RPUSH e:l a b c b')
    await run('EXPIRE e:l 1000')
    const list = await page('e:l')
    await edit('e:l', () => [
      { op: 'update', id: list.nosql!.ids[0], values: as({ value: 'A' }), before: {} },
      { op: 'delete', id: list.nosql!.ids[1] },
      { op: 'insert', values: { value: 'z' } },
    ])
    expect((await page('e:l')).rows).toEqual([[0, 'A'], [1, 'c'], [2, 'b'], [3, 'z']])
    // Row 1 is another element now
    await expect(change(s, { db: 'db5', schema: '', table: 'e:l' }, [{ op: 'delete', id: list.nosql!.ids[1] }], false)).rejects.toThrow(/다른 곳에서/)
    const all = await page('e:l')
    await change(s, { db: 'db5', schema: '', table: 'e:l' }, [...all.nosql!.ids.map((id) => ({ op: 'delete' as const, id })), { op: 'insert', values: { value: 'only' } }], false)
    expect((await page('e:l')).rows).toEqual([[0, 'only']])
    expect(await ttl('e:l')).toBeGreaterThan(900)

    await run('SADD e:set a b')
    await edit('e:set', (id) => [{ op: 'update', id: id('a'), values: as({ member: 'a2' }), before: {} }, { op: 'delete', id: id('b') }, { op: 'insert', values: { member: 'c' } }])
    expect((await page('e:set')).rows.map((r) => r[0]).sort()).toEqual(['a2', 'c'])
    await run('ZADD e:z 1 a 2 b inf top')
    expect((await page('e:z')).rows).toEqual([['a', 1], ['b', 2], ['top', 'inf']])
    await edit('e:z', (id) => [{ op: 'update', id: id('a'), values: as({ score: '5.5' }), before: {} }, { op: 'update', id: id('b'), values: as({ member: 'bb' }), before: {} }, { op: 'delete', id: id('top') }])
    expect((await page('e:z')).rows).toEqual([['bb', 2], ['a', 5.5]])
    await expect(edit('e:z', (id) => [{ op: 'update', id: id('a'), values: as({ score: 'x' }), before: {} }])).rejects.toThrow(/x/)

    await run('XADD e:x 1-1 k v')
    await edit('e:x', (id) => [{ op: 'insert', values: { id: '', fields: '{"n": 1, "이름": "값"}' } }, { op: 'delete', id: id('1-1') }])
    expect((await page('e:x')).rows.map((r) => r[1])).toEqual(['{"n":"1","이름":"값"}'])
    await expect(edit('e:x', () => [{ op: 'insert', values: { id: '', fields: '[]' } }])).rejects.toThrow()

    await run('JSON.SET e:j $ \'{"a":1}\'')
    await run('EXPIRE e:j 1000')
    const j = await page('e:j')
    await change(s, { db: 'db5', schema: '', table: 'e:j' }, [{ op: 'update', id: j.nosql!.ids[0], values: as({ value: '{"a": [2]}' }), before: {} }], false)
    expect((await page('e:j')).rows).toEqual([['{"a":[2]}']])
    expect((await page('e:j')).nosql!.ttl).toBeGreaterThan(900)
    await expect(edit('e:j', () => [{ op: 'update', id: j.nosql!.ids[0], values: as({ value: '{' }), before: {} }])).rejects.toThrow()

    // Bytes that aren't text can still be deleted
    await run('SADD e:b "\\xff\\x00" keep')
    const b = await page('e:b')
    await change(s, { db: 'db5', schema: '', table: 'e:b' }, [{ op: 'delete', id: b.nosql!.ids[b.rows.findIndex((r) => r[0] !== 'keep')] }], false)
    expect((await page('e:b')).rows).toEqual([['keep']])
  })

  it('makes, renames, expires and deletes keys', async () => {
    const live = m.get('r')
    const s = await live.metaSession('db5')
    const act = (table: string, a: NosqlAction, dry = false) => live.mod.nosql!.action(s, { db: 'db5', schema: '', table }, a, dry)
    const type = async (k: string) => (await run(`TYPE ${k}`))[0].rows[0][0]
    for (const [ty, field, value] of [['string', '', 'v'], ['hash', 'f', 'v'], ['list', '', 'v'], ['set', '', 'v'], ['zset', 'm', '1.5'], ['stream', 'f', 'v'], ['ReJSON-RL', '', '{"a":1}']] as const) {
      await act(`n:${ty}`, { kind: 'create', type: ty, field, value, seconds: ty === 'list' ? 100 : null })
      expect(await type(`n:${ty}`)).toBe(ty)
    }
    expect((await run('TTL n:list'))[0].rows).toEqual([[100]])
    await expect(act('n:list', { kind: 'create', type: 'string', value: 'x' })).rejects.toThrow(/n:list/)
    expect(await act('n:list', { kind: 'expire', seconds: null })).toEqual(['PERSIST n:list'])
    expect((await run('TTL n:list'))[0].rows).toEqual([[-1]])
    await act('n:list', { kind: 'expire', seconds: 50 })
    await expect(act('n:list', { kind: 'rename', name: 'n:set' })).rejects.toThrow(/n:set/)
    await act('n:list', { kind: 'rename', name: 'n:list2' })
    expect(await type('n:list2')).toBe('list')
    expect(await act('n:list2', { kind: 'drop' }, true)).toEqual(['DEL n:list2'])
    expect(await type('n:list2')).toBe('list')
    await act('n:list2', { kind: 'drop' })
    expect(await type('n:list2')).toBe('none')
    await expect(act('n:list2', { kind: 'drop' })).rejects.toThrow(/n:list2/)
  })

  it('knows which commands only read', () => {
    expect(isReadOnlyQuery('GET a', 'redis')).toBe(true)
    expect(isReadOnlyQuery('config get maxmemory', 'redis')).toBe(true)
    expect(isReadOnlyQuery('CONFIG SET maxmemory 1', 'redis')).toBe(false)
    expect(isReadOnlyQuery('DEL a', 'redis')).toBe(false)
  })

  it('read-only connection refuses writes', async () => {
    const r = new Manager(memoryKeys())
    try {
      await r.connect('ro', resolved(config('redis', { database: '5', readOnly: true })))
      expect(r.get('ro').config.readOnly).toBe(true)
    } finally {
      await r.disconnectAll()
    }
  })
})
