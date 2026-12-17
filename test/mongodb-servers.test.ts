// MongoDB 실제 서버 시험 (npm run test:db): 연결 → DB·컬렉션 → 문서 표(찾기 조건·정렬·쪽) → mongosh 문장 실행 → 원본 → 읽기 전용 판단
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Manager } from '../src/main/conn'
import * as ops from '../src/main/ops'
import { isDangerous, isReadOnlyQuery, splitSql } from '../src/shared/sql'
import { config, memoryKeys, resolved } from './exercise'

const ON = process.env.DBOARD_TEST_DBS === '1'

describe.skipIf(!ON)('MongoDB (server)', () => {
  const m = new Manager(memoryKeys())
  const run = async (sql: string, maxRows = 1000) => (await (await m.editorSession('m', 'ed', 'dboard_test', '')).run(sql, maxRows))[0]
  const ref = (table: string) => ({ db: 'dboard_test', schema: '', table })

  beforeAll(async () => {
    await m.connect('m', resolved(config('mongodb')))
    await run('db.dropDatabase()')
    const script = `
      db.users.insertMany([
        { name: '김철수', age: 31, tags: ['a', 'b'], joined: ISODate('2026-01-02T03:04:05Z'), addr: { city: '서울' } },
        { name: '이영희', age: 25, score: NumberDecimal('1.50') },
        { name: "O'Brien", age: 40, big: NumberLong('9007199254740993'), bin: BinData(0, 'AP8=') },
      ]);
      db.users.createIndex({ name: 1 }, { unique: true })
      db.createView('adults', 'users', [{ $match: { age: { $gte: 30 } } }])
      db.getCollection('log.events')
        .insertOne({ at: new Date(0), ok: true })
    `
    for (const st of splitSql(script, 'mongodb')) await run(st.text)
  }, 60_000)
  afterAll(() => m.disconnectAll())

  it('splits mongosh statements', () => {
    const parts = splitSql('db.a.find({\n x: 1 })\n  .sort({ x: -1 })\ndb.b.find() ; db.c.drop()\n// done', 'mongodb').map((x) => x.text)
    expect(parts).toEqual(['db.a.find({\n x: 1 })\n  .sort({ x: -1 })', 'db.b.find()', 'db.c.drop()'])
  })

  it('lists databases, collections and views', async () => {
    const live = m.get('m')
    expect(live.version).toMatch(/^MongoDB 8\./)
    const s = await live.metaSession('dboard_test')
    const dbs = await live.mod.databases(s, { showSystem: false })
    expect(dbs.databases).toContain('dboard_test')
    expect(dbs.databases).not.toContain('admin')
    const objs = await live.mod.objects(s, 'dboard_test', '', { showSystem: false })
    expect(objs.map((o) => `${o.name}:${o.kind}`)).toEqual(['adults:view', 'log.events:table', 'users:table'])
    const cols = await live.mod.columns(s, ref('users'))
    expect(cols[0]).toMatchObject({ name: '_id', pk: true, type: 'objectId' })
    expect(cols.map((c) => c.name)).toContain('joined')
    const ix = await live.mod.indexes(s, ref('users'))
    expect(ix.map((x) => `${x.name}:${x.unique}`)).toEqual(['_id_:false', 'name_1:true'])
  })

  it('shows documents as a table with filter, sort and paging', async () => {
    const live = m.get('m')
    const page = (q: Partial<{ filter: string; order: { column: string; desc: boolean }[]; offset: number; limit: number }>) =>
      ops.tableData(live, ref('users'), { filter: '', order: [], offset: 0, limit: 100, ...q })
    const all = await page({ order: [{ column: 'age', desc: false }] })
    const names = all.columns.map((c) => c.name)
    expect(names.slice(0, 3)).toEqual(['_id', 'name', 'age'])
    const at = (row: number, col: string) => all.rows[row][names.indexOf(col)]
    expect(at(0, 'name')).toBe('이영희')
    expect(at(0, 'score')).toBe('1.50')
    expect(at(1, 'joined')).toBe('2026-01-02T03:04:05.000Z')
    expect(at(1, 'tags')).toBe('["a","b"]')
    expect(at(1, 'addr')).toBe('{"city":"서울"}')
    expect(at(2, 'big')).toBe('9007199254740993')
    expect(at(2, 'bin')).toEqual({ bin: '00ff', size: 2 })
    expect(typeof at(0, '_id')).toBe('string')
    const f = await page({ filter: '{ age: { $gt: 30 } }', order: [{ column: 'age', desc: true }] })
    expect(f.rows.map((r) => r[f.columns.findIndex((c) => c.name === 'name')])).toEqual(["O'Brien", '김철수'])
    const p2 = await page({ order: [{ column: 'age', desc: false }], offset: 1, limit: 1 })
    expect(p2.rows).toHaveLength(1)
    expect(p2.hasMore).toBe(true)
    expect(await ops.countRows(live, ref('users'), '{ name: /^이/ }')).toBe(1)
    await expect(page({ filter: '{ age: ' })).rejects.toThrow()
    // 뷰도 문서 표
    expect((await ops.tableData(live, ref('adults'), { filter: '', order: [], offset: 0, limit: 10 })).rows).toHaveLength(2)
  })

  it('runs mongosh statements', async () => {
    const f = await run('db.users.find({ age: { $lt: 35 } }, { _id: 0, name: 1 }).sort({ age: 1 })')
    expect(f.columns!.map((c) => c.name)).toEqual(['name'])
    expect(f.rows).toEqual([['이영희'], ['김철수']])
    expect((await run('db.users.find().sort({ age: -1 }).limit(1)')).rows).toHaveLength(1)
    const trunc = await run('db.users.find()', 2)
    expect(trunc.rows).toHaveLength(2)
    expect(trunc.truncated).toBe(true)
    expect((await run('db.users.countDocuments({ age: { $gte: 30 } })')).rows).toEqual([[2]])
    expect((await run('db.users.find({ age: { $gte: 30 } }).count()')).rows).toEqual([[2]])
    expect((await run("db.users.distinct('age')")).rows).toEqual([[25], [31], [40]])
    const agg = await run('db.users.aggregate([{ $group: { _id: null, total: { $sum: "$age" } } }])')
    expect(agg.rows).toEqual([[null, 96]])
    const up = await run("db.users.updateOne({ name: '이영희' }, { $inc: { age: 1 } })")
    expect(up.affected).toBe(1)
    expect((await run("db.users.findOne({ name: '이영희' }, { age: 1, _id: 0 })")).rows).toEqual([[26]])
    expect((await run("db['log.events'].find({}, { _id: 0 })")).rows).toEqual([['1970-01-01T00:00:00.000Z', true]])
    expect((await run('db.log.events.countDocuments()')).rows).toEqual([[1]])
    expect((await run('db.runCommand({ ping: 1 })')).rows).toEqual([['ok', 1]])
    expect((await run('show collections')).rows.map((r) => r[0])).toEqual(['adults', 'log.events', 'users'])
    expect((await run("db.getSiblingDB('admin').getName()")).rows).toEqual([['admin']])
    await expect(run("db.users.insertOne({ name: '김철수' })")).rejects.toThrow(/duplicate key/)
    await expect(run('db.users.find({ $where: function() {} })')).rejects.toThrow()
    await expect(run('users.find()')).rejects.toThrow(/db\./)
    const del = await run("db.users.deleteOne({ name: 'nobody' })")
    expect(del.affected).toBe(0)
  })

  it('writes source that recreates collections, indexes and views', async () => {
    const live = m.get('m')
    const s = await live.metaSession('dboard_test')
    const ddl = await live.mod.ddl(s, ref('users'), 'table')
    expect(ddl).toMatch(/^db\.createCollection\("users"\)$/m)
    expect(ddl).toMatch(/^db\.getCollection\("users"\)\.createIndex\(\{"name":1\}, \{"name":"name_1","unique":true\}\)$/m)
    const view = await live.mod.ddl(s, ref('adults'), 'view')
    expect(view).toMatch(/^db\.createView\("adults", "users", \[/)
    // 원본으로 다른 DB에 다시 만들어 보기
    const other = await m.editorSession('m', 'ed2', 'dboard_copy', '')
    await other.run('db.dropDatabase()', 10)
    for (const st of splitSql(ddl, 'mongodb')) await other.run(st.text, 10)
    expect((await other.run('db.users.getIndexes()', 10))[0].rows).toHaveLength(2)
    await other.run('db.dropDatabase()', 10)
  })

  it('knows which statements only read or are dangerous', () => {
    const ro = (s: string) => isReadOnlyQuery(s, 'mongodb')
    expect(ro('db.users.find({}).sort({a: 1}).limit(5)')).toBe(true)
    expect(ro('db.users.aggregate([{ $match: {} }])')).toBe(true)
    expect(ro('db.users.aggregate([{ $out: "x" }])')).toBe(false)
    expect(ro('db.users.insertOne({})')).toBe(false)
    expect(ro('db.runCommand({ ping: 1 })')).toBe(true)
    expect(ro('db.runCommand({ drop: "users" })')).toBe(false)
    expect(ro('show dbs')).toBe(true)
    expect(ro("db.users.find({ note: '.insertOne(' })")).toBe(true)
    const danger = (s: string) => isDangerous(s, 'mongodb')
    expect(danger('db.users.deleteMany({})')).toBe(true)
    expect(danger('db.users.deleteMany({ a: 1 })')).toBe(false)
    expect(danger('db.users.updateMany({}, { $set: { a: 1 } })')).toBe(true)
    expect(danger('db.users.drop()')).toBe(true)
    expect(danger('db.dropDatabase()')).toBe(true)
    expect(isDangerous('FLUSHALL', 'redis')).toBe(true)
    expect(isDangerous('GET a', 'redis')).toBe(false)
  })
})
