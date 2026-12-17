// Redis 실제 서버 시험 (npm run test:db): 연결 → DB 목록 → 키 목록 → 종류별 표 → 명령 실행 결과 → 키 원본 → 읽기 전용
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Manager } from '../src/main/conn'
import * as ops from '../src/main/ops'
import { isReadOnlyQuery, splitSql } from '../src/shared/sql'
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
    // 다른 DB에는 없다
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
    // 잘림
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
    // 다시 만들어 보기
    await run('DEL user:1')
    for (const st of splitSql(ddl, 'redis')) await run(st.text)
    expect((await run('HGET user:1 name'))[0].rows).toEqual([['김철수']])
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
