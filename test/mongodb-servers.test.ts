import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Code } from 'mongodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Manager } from '../src/main/conn'
import type { MongoSession } from '../src/main/drivers/mongodb'
import { importNosql, previewNosql } from '../src/main/nosqlfile'
import * as ops from '../src/main/ops'
import { isDangerous, isReadOnlyQuery, splitSql } from '../src/shared/sql'
import type { CsvReadOptions, ExportFormat, NosqlImport, NosqlValue } from '../src/shared/types'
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
    const other = await m.editorSession('m', 'ed2', 'dboard_copy', '')
    await other.run('db.dropDatabase()', 10)
    for (const st of splitSql(ddl, 'mongodb')) await other.run(st.text, 10)
    expect((await other.run('db.users.getIndexes()', 10))[0].rows).toHaveLength(2)
    await other.run('db.dropDatabase()', 10)
  })

  it('edits fields without changing their type', async () => {
    const live = m.get('m')
    const s = await live.metaSession('dboard_test')
    const { nosql } = live.mod
    const r = ref('edit')
    await run(`db.edit.insertMany([
      { _id: 1, name: 'a', price: Double(5), qty: 5, big: NumberLong('7'), dec: NumberDecimal('1.50'), at: ISODate('2026-01-02T00:00:00Z'), tags: ['x'], none: null, 'a.b': 1 },
      { _id: ObjectId('0123456789abcdef01234567'), name: 'b', price: 2.5, extra: Double(1) },
      { _id: { k: 1 }, name: 'c', ts: Timestamp({ t: 5, i: 6 }) },
    ])`)
    const page = () => ops.tableData(live, r, { filter: '', order: [], offset: 0, limit: 100 })
    const d = await page()
    const names = d.columns.map((c) => c.name)
    const cell = (row: number, field: string) => d.rows[row][names.indexOf(field)]
    expect(d.nosql!.kinds![0][names.indexOf('price')]).toBe('double')
    expect(d.nosql!.kinds![0][names.indexOf('none')]).toBe('null')
    expect(d.nosql!.kinds![0][names.indexOf('extra')]).toBe('')
    expect([cell(2, 'ts'), d.nosql!.kinds![2][names.indexOf('ts')]]).toEqual(['Timestamp(5, 6)', 'timestamp'])
    const upd = (row: number, values: Record<string, NosqlValue | string>) => ({
      op: 'update' as const,
      id: d.nosql!.ids[row],
      values: Object.fromEntries(Object.entries(values).map(([k, v]) => [k, typeof v === 'string' ? { as: 'text' as const, text: v } : v])),
      before: Object.fromEntries(Object.keys(values).map((k) => [k, names.includes(k) ? cell(row, k) : null])),
    })
    const changes = [
      upd(0, { price: '6', qty: '7', big: '8', dec: '2.50', at: '2026-03-04', extra: '3', none: { as: 'literal', text: '[1, NumberLong(2)]' }, tags: { as: 'unset', text: '' } }),
      upd(1, { name: { as: 'null', text: '' } }),
      { op: 'delete' as const, id: d.nosql!.ids[2] },
    ]
    const dry = await nosql!.change(s, r, changes, true)
    expect(dry.done).toBe(0)
    expect(dry.commands[0]).toMatch(/^db\.edit\.updateOne\(\{ _id: 1, price: Double\(5\), .*\$set: \{ price: Double\(6\), qty: 7, big: NumberLong\("8"\)/)
    expect(dry.commands[2]).toBe('db.edit.deleteOne({ _id: { k: 1 } })')
    expect((await page()).rows).toEqual(d.rows)
    expect(await nosql!.change(s, r, changes, false)).toMatchObject({ done: 3, error: null })
    const doc = await nosql!.doc!.read(s, r, d.nosql!.ids[0])
    expect(doc.problem).toBeNull()
    expect(doc.text.replace(/\s+/g, ' ')).toBe('{ _id: 1, name: "a", price: Double(6), qty: 7, big: NumberLong("8"), dec: NumberDecimal("2.50"), at: ISODate("2026-03-04T00:00:00.000Z"), none: [1, NumberLong("2")], "a.b": 1, extra: Double(3) }')
    expect(doc.copy).not.toContain('_id')
    // The screen still shows the old values
    await expect(nosql!.change(s, r, [upd(0, { price: '9' })], false)).rejects.toThrow(/다른 곳에서/)
    await expect(nosql!.change(s, r, [{ op: 'delete', id: d.nosql!.ids[2] }], false)).rejects.toThrow(/다른 곳에서/)
    await expect(nosql!.change(s, r, [upd(1, { price: 'abc' })], true)).rejects.toThrow(/price/)
    await expect(nosql!.change(s, r, [upd(1, { _id: '5' })], true)).rejects.toThrow(/_id/)
    await expect(nosql!.change(s, r, [upd(1, { 'a.b': '5' })], true)).rejects.toThrow(/a\.b/)
  })

  it('stops at the failing change and says how many were saved', async () => {
    const live = m.get('m')
    const s = await live.metaSession('dboard_test')
    const r = ref('uniq')
    await run('db.uniq.insertMany([{ _id: 1, n: 1 }, { _id: 2, n: 2 }, { _id: 3, n: 3 }])')
    await run('db.uniq.createIndex({ n: 1 }, { unique: true })')
    const d = await ops.tableData(live, r, { filter: '', order: [], offset: 0, limit: 10 })
    const set = (row: number, text: string) => ({ op: 'update' as const, id: d.nosql!.ids[row], values: { n: { as: 'text' as const, text } }, before: { n: d.rows[row][1] } })
    const res = await live.mod.nosql!.change(s, r, [set(0, '10'), set(1, '3'), set(2, '30')], false)
    expect(res.done).toBe(1)
    expect(res.error).toMatch(/duplicate key/)
    await expect(live.mod.nosql!.change(s, r, [set(1, '3')], false)).rejects.toThrow(/duplicate key/)
    expect((await run('db.uniq.distinct("n")')).rows).toEqual([[2], [3], [10]])
    await expect(live.mod.nosql!.doc!.save(s, r, null, '[{ n: 50 }, { n: 2 }]', '')).rejects.toThrow(/1개는 넣었고 2번째/)
  })

  it('adds, replaces and copies whole documents', async () => {
    const live = m.get('m')
    const s = await live.metaSession('dboard_test')
    const r = ref('docs')
    const { doc, action } = live.mod.nosql!
    const read = async () => ops.tableData(live, r, { filter: '', order: [], offset: 0, limit: 10 })
    expect(await action(s, r, { kind: 'create' }, false)).toEqual(['db.createCollection("docs")'])
    await expect(action(s, r, { kind: 'create' }, true)).rejects.toThrow(/docs/)
    expect(await doc!.save(s, r, null, "{ _id: 1, a: Double(1), addr: { city: '서울', zip: NumberLong(5) } }", '')).toBe(1)
    const id = (await read()).nosql!.ids[0]
    const d = await doc!.read(s, r, id)
    await expect(doc!.save(s, r, id, d.text.replace('_id: 1', '_id: 2'), d.text)).rejects.toThrow(/_id/)
    await expect(doc!.save(s, r, id, '[1]', d.text)).rejects.toThrow()
    expect(await doc!.save(s, r, id, d.text.replace('"서울"', '"부산"'), d.text)).toBe(1)
    await expect(doc!.save(s, r, id, d.text, d.text)).rejects.toThrow(/다른 곳에서/)
    const now = await doc!.read(s, r, id)
    expect(now.text).toContain('zip: NumberLong("5")')
    expect(now.text).toContain('"부산"')
    expect(await doc!.save(s, r, null, now.copy, '')).toBe(1)
    expect(await doc!.value(s, r, id, 'addr')).toEqual({ text: expect.stringContaining('city: "부산"'), kind: 'object' })
    expect((await read()).rows).toHaveLength(2)
    // Values that text can't hold open read-only
    await m.get('m').metaSession('dboard_test').then((x) => (x as MongoSession).client.db('dboard_test').collection('docs').insertOne({ _id: 9 as never, f: new Code('x') }))
    const code = await doc!.read(s, r, '{"_id":{"$numberInt":"9"}}')
    expect(code.problem).toBeTruthy()
    expect(await action(s, r, { kind: 'clear' }, false)).toEqual(['db.docs.deleteMany({})'])
    expect((await read()).rows).toHaveLength(0)
    expect(await action(s, r, { kind: 'rename', name: 'docs.2' }, false)).toEqual(['db.docs.renameCollection("docs.2")'])
    expect(await action(s, ref('docs.2'), { kind: 'drop' }, false)).toEqual(['db.getCollection("docs.2").drop()'])
    await expect(action(s, r, { kind: 'expire', seconds: 1 }, false)).rejects.toThrow()
  })

  it('writes a collection to files and reads it back', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dboard-mongo-'))
    const read: CsvReadOptions = { delimiter: 'auto', header: true, encoding: 'auto', sheet: 0 }
    const live = m.get('m')
    const o = (p: Partial<NosqlImport> = {}): NosqlImport => ({ read, same: 'stop', skipEmpty: true, fields: [], keys: { as: 'hash', key: 0, value: 1, prefix: '' }, ...p })
    const save = async (table: string, format: ExportFormat, filter = '', order: { column: string; desc: boolean }[] = []) => {
      const file = path.join(dir, `${table}.${format}`)
      return { file, rows: await ops.exportTable(live, ref(table), filter, order, file, { format, table, dialect: 'mongodb', delimiter: ',', header: true, bom: true, nullText: '' }) }
    }
    const docs = async (table: string) => (await ops.tableData(live, ref(table), { filter: '', order: [{ column: '_id', desc: false }], limit: 100, offset: 0 }))
    try {
      // Every type survives JSON
      await run('db.filesrc.insertMany([{ _id: 1, i: 5, d: Double(5), l: NumberLong(7), big: NumberLong("9007199254740993"), dec: NumberDecimal("1.50"), at: ISODate("2026-01-02T03:04:05Z"), bin: BinData(0, "AP8="), n: null, o: { a: [1, { b: "x" }] } }, { _id: 2, s: "a,\\"b\\"\\nc" }, { _id: 3 }])')
      const json = await save('filesrc', 'json')
      expect(json.rows).toBe(3)
      expect(JSON.parse(fs.readFileSync(json.file, 'utf8'))).toHaveLength(3)
      const about = await previewNosql(live, ref(''), json.file, read)
      expect([about.shape, about.total, about.sample.length]).toEqual(['docs', 3, 3])
      expect(await importNosql(live, ref('filedst'), json.file, o())).toEqual({ done: 3, skipped: 0 })
      const [src, dst] = [await docs('filesrc'), await docs('filedst')]
      expect(dst.rows).toEqual(src.rows)
      expect(dst.nosql?.kinds).toEqual(src.nosql?.kinds)

      // The same _id: stop, skip, replace
      await run('db.filedst.deleteOne({ _id: 3 })')
      await run('db.filedst.updateOne({ _id: 2 }, { $set: { s: "changed" } })')
      await expect(importNosql(live, ref('filedst'), json.file, o())).rejects.toThrow(/0개를 넣은 뒤.*\n1번째 문서/)
      expect(await importNosql(live, ref('filedst'), json.file, o({ same: 'skip' }))).toEqual({ done: 1, skipped: 2 })
      expect((await run('db.filedst.countDocuments({ s: "changed" })')).rows).toEqual([[1]])
      expect(await importNosql(live, ref('filedst'), json.file, o({ same: 'replace' }))).toEqual({ done: 3, skipped: 0 })
      expect((await docs('filedst')).rows).toEqual(src.rows)

      // Another unique index is an error even when skipping
      await run('db.fileuniq.createIndex({ s: 1 }, { unique: true })')
      const twice = path.join(dir, 'twice.jsonl')
      fs.writeFileSync(twice, '{"s":"a"}\n{"s":"a"}\n{"s":"b"}\n')
      await expect(importNosql(live, ref('fileuniq'), twice, o({ same: 'skip' }))).rejects.toThrow('2번째 문서')

      // Tables: every field of every document, filter and sort
      const csv = await save('filesrc', 'csv', '{ _id: { $lt: 3 } }', [{ column: '_id', desc: true }])
      expect(csv.rows).toBe(2)
      const lines = fs.readFileSync(csv.file, 'utf8').replace(/^\uFEFF/, '')
      expect(lines.split('\r\n')[0]).toBe('_id,i,d,l,big,dec,at,bin,n,o,s')
      expect(lines.indexOf('2,')).toBeLessThan(lines.indexOf('1,5,'))
      for (const f of ['xlsx', 'xml', 'html', 'md', 'txt'] as const) expect((await save('filesrc', f)).rows, f).toBe(3)

      // Table file in: types from existing documents, nested fields, nothing written when one value is wrong
      const people = path.join(dir, 'people.csv')
      fs.writeFileSync(people, '_id,i,phone,city,memo\n10,1,01012345678,서울,\n11,2,0212345678,부산,hi\n')
      const pv = await previewNosql(live, ref('filesrc'), people, read)
      expect([pv.shape, pv.total, pv.kinds]).toEqual(['rows', 2, ['int', 'int', 'string', 'string', 'string']])
      const fields = [{ name: '_id', kind: 'int' }, { name: 'i', kind: 'long' }, { name: 'tel', kind: 'string' }, { name: 'addr.city', kind: 'string' }, { name: 'memo', kind: 'string' }]
      expect(await importNosql(live, ref('filecsv'), people, o({ fields }))).toEqual({ done: 2, skipped: 0 })
      expect((await run('db.filecsv.countDocuments({ i: { $type: "long" }, "addr.city": "서울", tel: "01012345678", memo: { $exists: false } })')).rows).toEqual([[1]])
      await expect(importNosql(live, ref('filebad'), people, o({ fields: fields.map((f) => ({ ...f, kind: f.name === 'memo' ? 'int' : f.kind })) }))).rejects.toThrow('2번째 행의 "memo"')
      expect((await run('db.filebad.countDocuments({})')).rows).toEqual([[0]])

      // More documents than one batch
      await run('db.filemany.insertMany([' + Array.from({ length: 2500 }, (_, i) => `{ _id: ${i}, v: "${i}" }`).join(',') + '])')
      const many = await save('filemany', 'json')
      expect(many.rows).toBe(2500)
      expect(await importNosql(live, ref('filemany2'), many.file, o())).toEqual({ done: 2500, skipped: 0 })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
      for (const c of ['filesrc', 'filedst', 'fileuniq', 'filecsv', 'filebad', 'filemany', 'filemany2']) await run(`db.${c}.drop()`)
    }
  }, 60_000)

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
