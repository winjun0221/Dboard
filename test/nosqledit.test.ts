import { BSON, Double, Int32, Long } from 'mongodb'
import { describe, expect, it } from 'vitest'
import { fromText, valueText } from '../src/main/drivers/mongo-edit'
import { parseValue } from '../src/main/drivers/mongo-shell'
import type { TableData } from '../src/shared/types'
import { joinPages } from '../src/renderer/src/views/nosqlPage'
import { formatTtl } from '../src/renderer/src/format'
import { checkNosqlAction, checkNosqlChanges } from '../src/main/guard'

const bytes = (v: unknown) => Buffer.from(BSON.serialize({ v })).toString('hex')

describe('MongoDB values as text', () => {
  it('reads back as the same BSON', () => {
    const src = `{
      i: 5, d: Double(5), f: 1.5, neg: -3, zero: Double(-0), big: Double(3000000000), l: NumberLong("9007199254740993"), m: NumberDecimal("1.50"),
      s: 'a"b\\n\\\\', u: UUID("7a0f1f0e-1111-4222-8333-444455556666"), o: ObjectId("0123456789abcdef01234567"), at: ISODate("2026-01-02T03:04:05.678Z"),
      b: BinData(0, "AP8="), re: /a\\/b"c/i, ts: Timestamp({ t: 5, i: 6 }), min: MinKey(), max: MaxKey(), nan: NaN, inf: -Infinity,
      n: null, t: true, a: [1, Double(2), [], {}], 'x.y': { $k: 1, __proto__: 2, constructor: 3 },
    }`
    const v = parseValue(src)
    const exact = BSON.deserialize(BSON.serialize(v as never), { promoteValues: false, promoteLongs: false, bsonRegExp: true })
    for (const text of [valueText(exact), valueText(exact, '')]) expect(bytes(parseValue(text))).toBe(bytes(v))
    expect(valueText(exact)).toContain('d: Double(5)')
    expect(valueText(exact)).toContain('big: 3000000000')
    expect(valueText(exact)).toContain('__proto__: 2')
  })

  it('keeps the type of the field a text is typed into', () => {
    expect(fromText('5', 'double', 'a')).toBeInstanceOf(Double)
    expect(fromText('5', 'int', 'a')).toBeInstanceOf(Int32)
    expect(fromText('5', 'long', 'a')).toBeInstanceOf(Long)
    expect(fromText('9007199254740993', 'int', 'a')).toEqual(Long.fromString('9007199254740993'))
    expect(fromText('1.50', 'decimal', 'a')!.toString()).toBe('1.50')
    expect(fromText('5', 'string', 'a')).toBe('5')
    expect(fromText('TRUE', 'bool', 'a')).toBe(true)
    expect((fromText('2026-01-02 03:04', 'date', 'a') as Date).toISOString()).toBe('2026-01-02T03:04:00.000Z')
    expect((fromText('2026-01-02T03:04:05+09:00', 'date', 'a') as Date).toISOString()).toBe('2026-01-01T18:04:05.000Z')
    expect(fromText('x', '', 'a')).toBe('x')
    expect(fromText('7', 'null', 'a')).toBeInstanceOf(Int32)
    for (const [text, kind] of [['abc', 'int'], ['', 'double'], ['2026-02-30', 'date'], ['어제', 'date'], ['yes', 'bool'], ['12', 'objectId'], ['99999999999999999999', 'long'], ['x', 'uuid'], ['[]', 'array']]) expect(() => fromText(text, kind, 'a')).toThrow(/"a"/)
  })
})

describe('requests from the screen', () => {
  it('lets only known shapes through', () => {
    expect(checkNosqlChanges([{ op: 'update', id: 'x', values: { a: { as: 'text', text: '1' } }, before: { a: 1 } }])).toHaveLength(1)
    for (const v of [[], [{ op: 'update', id: 'x', values: {}, before: {} }], [{ op: 'update', id: 'x', values: { a: { as: 'code', text: '' } }, before: {} }], [{ op: 'delete' }], [{ op: 'insert', values: { a: 1 } }]]) expect(() => checkNosqlChanges(v)).toThrow()
    expect(checkNosqlAction({ kind: 'expire', seconds: null })).toEqual({ kind: 'expire', seconds: null })
    for (const v of [{ kind: 'flush' }, { kind: 'rename', name: '' }, { kind: 'expire', seconds: 0 }, { kind: 'create', type: 'geo' }]) expect(() => checkNosqlAction(v)).toThrow()
  })
})

describe('data view', () => {
  it('lines up pages of documents with other fields', () => {
    const page = (names: string[], rows: TableData['rows'], kinds: string[][]): TableData => ({ columns: names.map((name) => ({ name, type: '' })), rows, rowids: null, hasMore: false, key: { kind: 'all', columns: [] }, ms: 1, nosql: { ids: rows.map((r) => String(r[0])), kinds } })
    const d = joinPages(page(['_id', 'a', 'b'], [[1, 'a1', 'b1']], [['int', 'string', 'string']]), page(['_id', 'b', 'c'], [[2, 'b2', 'c2']], [['int', 'string', 'string']]))
    expect(d.columns.map((c) => c.name)).toEqual(['_id', 'a', 'b', 'c'])
    expect(d.rows).toEqual([[1, 'a1', 'b1', null], [2, null, 'b2', 'c2']])
    expect(d.nosql).toEqual({ ids: ['1', '2'], kinds: [['int', 'string', 'string', ''], ['int', '', 'string', 'string']] })
  })

  it('writes the time left in two units', () => {
    expect([0, 5, 65, 3700, 7200, 90061].map(formatTtl)).toEqual(['0초', '5초', '1분 5초', '1시간 1분', '2시간', '1일 1시간'])
  })
})
