import { Decimal128, Double, Int32, Long, ObjectId } from 'mongodb'
import { describe, expect, it } from 'vitest'
import { ejson, guessKind, parseDocs, rowsToDocs } from '../src/main/drivers/mongo-file'
import { isKeysFile, parseKeys, rowsToKeys } from '../src/main/drivers/redis-file'
import { checkCsvWrite, checkNosqlImport, checkTask } from '../src/main/guard'

const read = { delimiter: 'auto', header: true, encoding: 'auto', sheet: 0 }

describe('MongoDB files', () => {
  it('writes readable JSON that keeps number types', () => {
    const doc = { i: new Int32(5), d: new Double(5), f: new Double(1.5), l: new Long(7), big: Long.fromString('9007199254740993'), wide: Long.fromNumber(3e9), dec: Decimal128.fromString('1.50'), at: new Date(0), old: new Date(-1), s: 'a"b', n: null, a: [new Int32(1), { __proto__x: true }] }
    const text = ejson(doc)
    expect(text).toContain('"i":5,"d":{"$numberDouble":"5.0"},"f":1.5,"l":{"$numberLong":"7"},"big":{"$numberLong":"9007199254740993"},"wide":3000000000,')
    expect(text).toContain('"at":{"$date":"1970-01-01T00:00:00Z"}')
    const [back] = parseDocs(`[${text}]`)
    for (const k of Object.keys(doc) as (keyof typeof doc)[]) expect(back[k], k).toEqual(doc[k])
  })

  it('reads arrays, one document, one per line, and says where it fails', () => {
    expect(parseDocs('[{"a":1},{"a":2}]')).toHaveLength(2)
    expect(parseDocs('{\n "a": 1\n}')).toEqual([{ a: new Int32(1) }])
    expect(parseDocs('{"_id":{"$oid":"65a000000000000000000001"}}\n\n{"a":2}\n')).toEqual([{ _id: new ObjectId('65a000000000000000000001') }, { a: new Int32(2) }])
    expect(() => parseDocs('{"a":1}\n{"a":\n')).toThrow('2번째 줄')
    expect(() => parseDocs('[{"a":1}, 5]')).toThrow('2번째 항목')
    expect(() => parseDocs('[{"a":1}')).toThrow('JSON 파일')
  })

  it('guesses types only where nothing is lost', () => {
    expect(guessKind(['1', '', '-20'])).toBe('int')
    expect(guessKind(['1', '2.50'])).toBe('double')
    expect(guessKind(['01012345678'])).toBe('string')
    expect(guessKind(['1', 'a'])).toBe('string')
    expect(guessKind(['true', 'false'])).toBe('bool')
    expect(guessKind(['2026-01-02T03:04:05.000Z'])).toBe('date')
    expect(guessKind(['2026-01-02'])).toBe('string')
    expect(guessKind(['65a000000000000000000001'])).toBe('objectId')
    expect(guessKind(['{"a":1}', '[1]'])).toBe('json')
    expect(guessKind(['[a] text'])).toBe('string')
    expect(guessKind([''])).toBe('string')
  })

  it('turns rows into documents', () => {
    const fields = [{ name: 'n', kind: 'int' }, { name: 'address.city', kind: 'string' }, { name: 'address.zip', kind: 'string' }, null, { name: 'tags', kind: 'json' }]
    expect(rowsToDocs([['5', '서울', '04524', 'x', '[1,"a"]'], ['', '', '1', '', '']], fields, true)).toEqual([{ n: new Int32(5), address: { city: '서울', zip: '04524' }, tags: [new Int32(1), 'a'] }, { address: { zip: '1' } }])
    expect(rowsToDocs([['', '', '', '', '']], fields, false)).toEqual([{ n: null, address: { city: '', zip: '' }, tags: null }])
    expect(() => rowsToDocs([['1'], ['x']], [{ name: 'n', kind: 'int' }], true)).toThrow('2번째 행의 "n"')
    expect(() => rowsToDocs([['1', '2']], [{ name: 'a', kind: 'int' }, { name: 'a.b', kind: 'int' }], true)).toThrow('겹쳐요')
    expect(() => rowsToDocs([['1']], [{ name: '__proto__.x', kind: 'int' }], true)).toThrow('쓸 수 없는')
    expect(() => rowsToDocs([['1']], [null], true)).toThrow('하나 이상')
  })
})

describe('Redis files', () => {
  it('reads a keys file and says which key is wrong', () => {
    const list = [{ key: 'h', type: 'hash', ttl: 5, value: { a: '1', b: { base64: '/w==' } } }, { key: { base64: '/w==' }, type: 'zset', value: [['m', 1.5], ['n', '-inf']] }, { key: 's', type: 'stream', value: [{ id: '1-1', fields: [['f', 'v'], ['f', 'w']] }] }]
    expect(isKeysFile(list)).toBe(true)
    expect(isKeysFile([{ key: 'a', value: 1 }])).toBe(false)
    const [h, z, s] = parseKeys(list)
    expect([h.ttl, h.items.map((x) => x.map((y) => Buffer.from(y as Buffer).toString('hex')))]).toEqual([5, [['61', '31'], ['62', 'ff']]])
    expect([z.key.toString('hex'), z.items[1][0]]).toEqual(['ff', '-inf'])
    expect(s.items[0]).toHaveLength(5)
    expect(() => parseKeys([list[0], { key: 'x', type: 'list', value: 'no' }])).toThrow('2번째 키')
    expect(() => parseKeys([{ key: 'x', type: 'zset', value: [['m', 'big']] }])).toThrow('점수')
    expect(() => parseKeys([{ key: 'x', type: 'string', ttl: -1, value: 'a' }])).toThrow('ttl')
  })

  it('turns rows into keys', () => {
    const o = { as: 'hash' as const, key: 0, value: 1, prefix: 'user:' }
    const [a] = rowsToKeys([['1', 'kim', '']], o, ['id', 'name', 'city'], true)
    expect([a.key.toString(), a.type, a.items]).toEqual(['user:1', 'hash', [['id', '1'], ['name', 'kim']]])
    expect(rowsToKeys([['1', 'kim']], { ...o, as: 'string' }, [], true)[0].items).toEqual([['kim']])
    expect(() => rowsToKeys([['1'], ['']], o, ['id'], true)).toThrow('2번째 행')
  })
})

it('checks import options, tasks and result files', () => {
  const o = { read, same: 'skip', skipEmpty: true, fields: [null, { name: 'a', kind: 'int' }], keys: { as: 'hash', key: 0, value: 1, prefix: '' } }
  expect(checkNosqlImport(o).fields).toEqual(o.fields)
  for (const bad of [{ same: 'x' }, { fields: [{ name: 'a', kind: 'regex' }] }, { keys: { ...o.keys, key: -1 } }]) expect(() => checkNosqlImport({ ...o, ...bad })).toThrow()
  const file = process.platform === 'win32' ? 'C:\\a.json' : '/a.json'
  expect(checkTask({ name: 'k', kind: 'keys', keys: { connId: 'c', db: 'db0', pattern: 'a:*', file } }).keys?.pattern).toBe('a:*')
  expect(() => checkTask({ name: 'k', kind: 'keys', keys: { connId: 'c', db: 'db0', pattern: '', file: file.replace('json', 'csv') } })).toThrow()
  // Results of Redis and MongoDB commands could not be saved
  expect(checkCsvWrite({ dialect: 'mongodb' }).dialect).toBe('mongodb')
})
