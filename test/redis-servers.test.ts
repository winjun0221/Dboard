import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Manager } from '../src/main/conn'
import { importNosql, previewNosql } from '../src/main/nosqlfile'
import * as ops from '../src/main/ops'
import { isReadOnlyQuery, splitSql } from '../src/shared/sql'
import type { Cell, CsvReadOptions, ExportFormat, NosqlAction, NosqlChange, NosqlImport } from '../src/shared/types'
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

  it('writes keys to files and reads them back', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dboard-redis-'))
    const read: CsvReadOptions = { delimiter: 'auto', header: true, encoding: 'auto', sheet: 0 }
    const live = m.get('r')
    const place = (db: string, table = '') => ({ db, schema: '', table })
    const o = (p: Partial<NosqlImport> = {}): NosqlImport => ({ read, same: 'skip', skipEmpty: true, fields: [], keys: { as: 'hash', key: 0, value: 1, prefix: '' }, ...p })
    const keys = async (pattern: string, name: string) => {
      const file = path.join(dir, name)
      return { file, ...(await live.mod.nosql!.exportKeys!(await live.metaSession('db5'), pattern, file)) }
    }
    const one = async (cmd: string, db = 'db6') => (await run(cmd, db))[0].rows
    try {
      await run('FLUSHDB', 'db6')
      for (const c of ['SET f:s "안녕 \\"x\\""', 'SET f:empty ""', 'SET f:bin "\\x00\\xff"', 'SET "f:\\xff" b', 'HSET f:h a 1 "\\xfe" 2 "한 글" 3', 'RPUSH f:l b a b', 'SADD f:set x y', 'ZADD f:z 1.5 m -inf n', 'XADD f:x 1-1 k v k w', 'XADD f:x 2-0 k z', 'EXPIRE f:s 500']) await run(c)
      await run(`RPUSH f:big ${Array.from({ length: 12_345 }, (_, i) => i).join(' ')}`)
      await run(`HSET f:bigh ${Array.from({ length: 6000 }, (_, i) => `k${i} v${i}`).join(' ')}`)
      const a = await keys('f:*', 'a.json')
      expect([a.rows, a.skipped]).toEqual([11, 0])
      const pv = await previewNosql(live, place('db6'), a.file, read)
      expect([pv.shape, pv.total]).toEqual(['keys', 11])
      expect(await importNosql(live, place('db6'), a.file, o())).toEqual({ done: 11, skipped: 0 })
      for (const c of ['GET f:s', 'GET f:bin', 'GET f:empty', 'GET "f:\\xff"', 'LRANGE f:l 0 -1', 'LRANGE f:big 0 -1', 'ZRANGE f:z 0 -1 WITHSCORES', 'XRANGE f:x - +', 'HGET f:h "\\xfe"', 'HGET f:bigh k5999', 'HLEN f:bigh', 'SCARD f:set', 'TYPE f:x']) expect(await one(c), c).toEqual(await one(c, 'db5'))
      expect(Number((await one('TTL f:s'))[0][0])).toBeGreaterThan(490)
      expect(await one('TTL f:l')).toEqual([[-1]])

      // Keys that are there: skip, stop, replace (nothing of the old value stays)
      await run('RPUSH f:l extra', 'db6')
      await run('DEL f:set', 'db6')
      expect(await importNosql(live, place('db6'), a.file, o())).toEqual({ done: 1, skipped: 10 })
      expect(await one('LLEN f:l')).toEqual([[4]])
      await expect(importNosql(live, place('db6'), a.file, o({ same: 'stop' }))).rejects.toThrow('이미 있는 키예요')
      expect(await importNosql(live, place('db6'), a.file, o({ same: 'replace' }))).toEqual({ done: 11, skipped: 0 })
      expect(await one('LLEN f:l')).toEqual([[3]])

      // One key as a table
      const save = async (key: string, format: ExportFormat) => {
        const file = path.join(dir, `k.${format}`)
        const rows = await ops.exportTable(live, place('db5', key), '', [], file, { format, table: key, dialect: 'redis', delimiter: ',', header: true, bom: false, nullText: '' })
        return { rows, text: format === 'xlsx' ? '' : fs.readFileSync(file, 'utf8') }
      }
      expect((await save('f:big', 'csv')).rows).toBe(12_345)
      const z = await save('f:z', 'json')
      expect([z.rows, JSON.parse(z.text).length]).toEqual([2, 2])
      expect((await save('f:l', 'csv')).text.trim().split(/\r?\n/).slice(1)).toEqual(['0,b', '1,a', '2,b'])
      expect((await save('f:h', 'xlsx')).rows).toBe(3)
      await expect(save('f:none', 'csv')).rejects.toThrow('f:none')

      // Table files: a hash or a string per row
      const csv = path.join(dir, 'users.csv')
      fs.writeFileSync(csv, 'id,name,city\n1,김철수,\n2,이영희,부산\n')
      const rows = await previewNosql(live, place('db6'), csv, read)
      expect([rows.shape, rows.total, rows.headers]).toEqual(['rows', 2, ['id', 'name', 'city']])
      const fields = ['id', 'name', 'city'].map((name) => ({ name, kind: 'string' }))
      expect(await importNosql(live, place('db6'), csv, o({ fields, keys: { as: 'hash', key: 0, value: 1, prefix: 'u:' } }))).toEqual({ done: 2, skipped: 0 })
      expect(await one('HKEYS u:1')).toHaveLength(2)
      expect(await one('HGET u:2 city')).toEqual([['부산']])
      expect(await importNosql(live, place('db6'), csv, o({ fields, keys: { as: 'string', key: 0, value: 1, prefix: 'n:' } }))).toEqual({ done: 2, skipped: 0 })
      expect(await one('GET n:2')).toEqual([['이영희']])

      // The same key twice in a file
      fs.writeFileSync(csv, 'id,name\n1,a\n2,b\n1,c\n')
      const twice = (same: NosqlImport['same']) => importNosql(live, place('db6'), csv, o({ same, fields, keys: { as: 'string', key: 0, value: 1, prefix: 't:' } }))
      await expect(twice('stop')).rejects.toThrow(/2개를 넣은 뒤.*\nt:1/)
      expect(await one('GET t:1')).toEqual([['a']])
      await run('DEL t:1 t:2', 'db6')
      expect(await twice('skip')).toEqual({ done: 2, skipped: 1 })
      expect(await twice('replace')).toEqual({ done: 3, skipped: 0 })
      expect(await one('GET t:1')).toEqual([['c']])

      // The tree connection stays in its own DB afterwards
      expect((await live.mod.objects(await live.metaSession('db5'), 'db5', '', { showSystem: false })).some((x) => x.name === 'user:1')).toBe(true)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
      await run('FLUSHDB', 'db6')
      await run('DEL f:s f:empty f:bin "f:\\xff" f:h f:l f:set f:z f:x f:big f:bigh')
    }
  }, 60_000)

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
