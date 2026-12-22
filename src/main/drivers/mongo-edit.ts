// Editing MongoDB documents without changing BSON types: documents are read raw, shown as mongosh text and written back typed
import { BSON, Binary, BSONRegExp, Decimal128, Double, Int32, Long, MaxKey, MinKey, MongoBulkWriteError, ObjectId, Timestamp, UUID, type Collection, type Db, type Document } from 'mongodb'
import { t } from '../../shared/i18n'
import { mongoCollection } from '../../shared/nosql'
import type { Cell, NosqlAction, NosqlChange, NosqlDoc, NosqlDone, NosqlValue } from '../../shared/types'
import { errorMessage } from '../errors'
import { parseValue } from './mongo-shell'
import { bsonType, docCell } from './mongo-values'

/** Keep int/long/double apart and regexes as stored */
export const EXACT = { promoteValues: false, promoteLongs: false, bsonRegExp: true } as const
/** Longest command shown in the preview */
const MAX_TEXT = 100_000
const READ_CHUNK = 200

export const isPlain = (v: unknown): v is Document => {
  if (typeof v !== 'object' || v === null) return false
  const p = Object.getPrototypeOf(v) as unknown
  return p === Object.prototype || p === null
}

const numberText = (n: number) => (Object.is(n, -0) ? '-0' : String(n))
const isInt32 = (n: number) => Number.isInteger(n) && !Object.is(n, -0) && n >= -2147483648 && n <= 2147483647

/** mongosh text that parseValue reads back as the same BSON. pad = null: one line */
export function valueText(v: unknown, pad: string | null = null): string {
  if (v === null) return 'null'
  if (typeof v === 'string') return JSON.stringify(v)
  if (typeof v === 'boolean') return String(v)
  if (typeof v === 'number') return numberText(v)
  if (v instanceof Int32) return String(v.valueOf())
  // A bare 5 would be stored as an int
  if (v instanceof Double) return isInt32(v.valueOf()) ? `Double(${v.valueOf()})` : numberText(v.valueOf())
  // Timestamp extends Long
  if (v instanceof Timestamp) return `Timestamp({ t: ${v.t}, i: ${v.i} })`
  if (v instanceof Long) return `NumberLong("${v.toString()}")`
  if (v instanceof Decimal128) return `NumberDecimal("${v.toString()}")`
  if (v instanceof ObjectId) return `ObjectId("${v.toHexString()}")`
  if (v instanceof Date) return `ISODate("${v.toISOString()}")`
  if (v instanceof UUID) return `UUID("${v.toHexString(true)}")`
  if (v instanceof Binary) return `BinData(${v.sub_type}, "${v.toString('base64')}")`
  if (v instanceof BSONRegExp) return `RegExp(${JSON.stringify(v.pattern)}, ${JSON.stringify(v.options)})`
  if (v instanceof RegExp) return `RegExp(${JSON.stringify(v.source)}, ${JSON.stringify(v.flags)})`
  if (v instanceof MinKey) return 'MinKey()'
  if (v instanceof MaxKey) return 'MaxKey()'
  const list = Array.isArray(v)
  if (!list && !isPlain(v)) throw new Error(t('글로 옮길 수 없는 종류의 값이 있어요'))
  const inner = pad === null ? null : pad + '  '
  const items = list
    ? v.map((x) => valueText(x, inner))
    : Object.keys(v).map((k) => `${/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k)}: ${valueText(v[k], inner)}`)
  const [open, close] = list ? ['[', ']'] : ['{', '}']
  if (!items.length) return open + close
  const one = list ? `[${items.join(', ')}]` : `{ ${items.join(', ')} }`
  if (inner === null || (pad !== '' && one.length <= 80 && !one.includes('\n'))) return one
  return `${open}\n${items.map((x) => inner + x).join(',\n')}\n${pad}${close}`
}

const rowId = (id: unknown) => BSON.EJSON.stringify({ _id: id }, { relaxed: false })
export const docId = (d: Document) => (Object.hasOwn(d, '_id') ? rowId(d._id) : '')

function parseId(id: string): unknown {
  const o = BSON.EJSON.parse(id, { relaxed: false }) as Document
  if (!isPlain(o) || !Object.hasOwn(o, '_id')) throw new Error(t('잘못된 요청'))
  return o._id
}

const changed = (id: unknown) => new Error(t('조회한 뒤에 다른 곳에서 바뀌거나 지워진 문서가 있어서 저장하지 않았어요 ({id}). 새로고침한 뒤 다시 고쳐 주세요.', { id: valueText(id) }))

/** Raw bytes by row id */
async function readRaw(col: Collection, ids: unknown[]): Promise<Map<string, Uint8Array>> {
  const out = new Map<string, Uint8Array>()
  for (let i = 0; i < ids.length; i += READ_CHUNK) {
    const cur = col.find({ _id: { $in: ids.slice(i, i + READ_CHUNK) as never[] } }, { raw: true })
    for (const b of (await cur.toArray()) as unknown as Uint8Array[]) out.set(docId(BSON.deserialize(b, EXACT)), b)
  }
  return out
}

async function readOne(col: Collection, id: string): Promise<{ raw: Uint8Array; doc: Document }> {
  const _id = parseId(id)
  const raw = (await readRaw(col, [_id])).get(rowId(_id))
  if (!raw) throw new Error(t('문서를 찾지 못했어요. 새로고침한 뒤 다시 해 주세요.'))
  return { raw, doc: BSON.deserialize(raw, EXACT) }
}

const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i
const INTEGER = /^[+-]?\d+$/
const DATE = /^(\d{4}-\d\d-\d\d)(?:[T ](\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?)\s*(Z|[+-]\d\d:?\d\d)?)?$/i

/** Typed text as the given BSON type */
export function fromText(text: string, kind: string, field: string): unknown {
  const s = text.trim()
  const bad = (what: string) => new Error(t('"{field}"은(는) {what} 필드라 "{text}"을(를) 넣을 수 없어요. 종류를 바꾸려면 칸 메뉴의 "값 보기·고치기"를 써 주세요.', { field, what, text: text.length > 60 ? text.slice(0, 60) + '…' : text }))
  switch (kind) {
    case 'string':
      return text
    case 'int':
    case 'long':
    case 'double': {
      if (!NUMBER.test(s) && !(kind === 'double' && /^([+-]?Infinity|NaN)$/.test(s))) throw bad(t('숫자'))
      if (kind !== 'double' && INTEGER.test(s)) {
        const n = BigInt(s.replace(/^\+/, ''))
        if (n < -(2n ** 63n) || n >= 2n ** 63n) throw bad(t('정수'))
        return kind === 'int' && isInt32(Number(n)) ? new Int32(Number(n)) : Long.fromBigInt(n)
      }
      return new Double(Number(s))
    }
    case 'decimal':
      if (!NUMBER.test(s)) throw bad(t('숫자'))
      return Decimal128.fromString(s)
    case 'bool':
      if (!/^(true|false)$/i.test(s)) throw bad('true/false')
      return s.toLowerCase() === 'true'
    case 'date': {
      const m = DATE.exec(s)
      // The grid shows UTC, so text without a zone is UTC too
      const d = m ? new Date(m[2] ? `${m[1]}T${m[2]}${m[3]?.toUpperCase() ?? 'Z'}` : m[1]) : null
      // Date rolls 02-30 over to March
      if (!d || Number.isNaN(d.getTime()) || new Date(m![1]).toISOString().slice(0, 10) !== m![1]) throw bad(t('날짜'))
      return d
    }
    case 'objectId':
      if (!/^[0-9a-f]{24}$/i.test(s)) throw bad('ObjectId')
      return new ObjectId(s)
    case 'uuid':
      if (!UUID.isValid(s)) throw bad('UUID')
      return new UUID(s)
    case '':
    case 'null':
      // No document says which type this field has
      if (INTEGER.test(s) || NUMBER.test(s)) return fromText(s, INTEGER.test(s) ? 'int' : 'double', field)
      return /^(true|false)$/.test(s) ? s === 'true' : text
    default:
      throw new Error(t('"{field}"은(는) 칸에 바로 입력해서 고칠 수 없는 종류예요 ({kind}). 칸 메뉴의 "값 보기·고치기"를 써 주세요.', { field, kind }))
  }
}

/** Filter that matches only while the field still has this value */
const still = (v: unknown) => (Array.isArray(v) || isPlain(v) || v instanceof BSONRegExp ? { $eq: v } : v)
const sameCell = (a: Cell, b: Cell) => JSON.stringify(a) === JSON.stringify(b)

export async function changeDocs(col: Collection, changes: NosqlChange[], dry: boolean): Promise<NosqlDone> {
  const name = mongoCollection(col.collectionName)
  const ids = changes.map((c) => {
    if (c.op === 'insert') throw new Error(t('잘못된 요청'))
    return parseId(c.id)
  })
  const raws = await readRaw(col, ids)
  const kinds = new Map<string, string>()
  /** Type other documents use for a field that is null or missing here */
  const usualKind = async (field: string) => {
    if (!kinds.has(field)) {
      const d = await col.findOne({ [field]: { $exists: true, $ne: null } }, { ...EXACT, projection: { [field]: 1 } })
      kinds.set(field, d ? bsonType(d[field]) : '')
    }
    return kinds.get(field)!
  }
  const steps: { text: string; run: () => Promise<boolean> }[] = []
  for (const [i, c] of changes.entries()) {
    const _id = ids[i]
    const raw = raws.get(rowId(_id))
    if (!raw) throw changed(_id)
    if (c.op === 'delete') {
      steps.push({ text: `${name}.deleteOne(${valueText({ _id })})`, run: async () => (await col.deleteOne({ _id: _id as never })).deletedCount === 1 })
      continue
    }
    if (c.op !== 'update') continue
    const doc = BSON.deserialize(raw, EXACT)
    const filter: Document = { _id }
    const set: Document = {}
    const unset: Document = {}
    for (const [field, v] of Object.entries(c.values)) {
      if (field === '_id') throw new Error(t('_id는 바꿀 수 없어요. 문서를 복제한 뒤 원래 문서를 지워 주세요.'))
      // $set would read these as a path or an operator
      if (!field || field.includes('.') || field.startsWith('$')) throw new Error(t('이름이 비었거나 . 이나 $가 들어간 필드는 칸에서 고칠 수 없어요: {field}. "문서 고치기"를 써 주세요.', { field }))
      const has = Object.hasOwn(doc, field)
      if (!sameCell(docCell(has ? doc[field] : null), c.before[field] ?? null)) throw changed(_id)
      filter[field] = has ? still(doc[field]) : { $exists: false }
      if (v.as === 'unset') unset[field] = ''
      else set[field] = await nextValue(v, field, has ? bsonType(doc[field]) : '', usualKind)
    }
    const update: Document = { ...(Object.keys(set).length ? { $set: set } : {}), ...(Object.keys(unset).length ? { $unset: unset } : {}) }
    if (!Object.keys(update).length) throw new Error(t('잘못된 요청'))
    steps.push({ text: `${name}.updateOne(${valueText(filter)}, ${valueText(update)})`, run: async () => (await col.updateOne(filter, update)).matchedCount === 1 })
  }
  const commands = steps.map((x) => (x.text.length > MAX_TEXT ? x.text.slice(0, MAX_TEXT) + ' /* … */' : x.text))
  if (dry) return { commands, done: 0, error: null }
  let done = 0
  for (const [i, x] of steps.entries()) {
    try {
      if (!(await x.run())) throw changed(ids[i])
    } catch (e) {
      if (!done) throw e
      return { commands, done, error: errorMessage(e) }
    }
    done++
  }
  return { commands, done, error: null }
}

async function nextValue(v: NosqlValue, field: string, kind: string, usualKind: (field: string) => Promise<string>): Promise<unknown> {
  if (v.as === 'null') return null
  if (v.as === 'text') return fromText(v.text, kind === '' || kind === 'null' ? await usualKind(field) : kind, field)
  if (!v.text.trim()) throw new Error(t('값이 비어 있어요: {field}', { field }))
  return parseValue(v.text)
}

function docText(doc: Document): string {
  return valueText(doc, '')
}

export async function readDoc(col: Collection, id: string): Promise<NosqlDoc> {
  const { raw, doc } = await readOne(col, id)
  try {
    const text = docText(doc)
    const same = Buffer.compare(BSON.serialize(parseValue(text) as Document), raw) === 0
    const { _id, ...rest } = doc
    return { text, copy: docText(rest), problem: same ? null : t('이 문서에는 글로 그대로 옮길 수 없는 값이 있어서 통째로 고칠 수 없어요. 칸에서 고치거나 명령 편집기를 써 주세요.') }
  } catch (e) {
    const text = BSON.EJSON.stringify(doc, undefined, 2, { relaxed: false })
    return { text, copy: text, problem: errorMessage(e) }
  }
}

export async function readValue(col: Collection, id: string, field: string): Promise<{ text: string; kind: string }> {
  const { doc } = await readOne(col, id)
  if (!Object.hasOwn(doc, field)) return { text: '', kind: '' }
  return { text: valueText(doc[field], ''), kind: bsonType(doc[field]) }
}

export async function saveDoc(col: Collection, id: string | null, text: string, before: string): Promise<number> {
  if (!text.trim()) throw new Error(t('문서가 비어 있어요. { 필드: 값 } 모양으로 써 주세요.'))
  const next = parseValue(text)
  if (id === null) {
    const docs = Array.isArray(next) ? next : [next]
    if (!docs.length || !docs.every(isPlain)) throw new Error(t('문서는 { 필드: 값 } 모양이어야 해요. 여러 개는 [ { … }, { … } ]로 써 주세요.'))
    if (docs.length === 1) {
      await col.insertOne(docs[0])
      return 1
    }
    try {
      return (await col.insertMany(docs)).insertedCount
    } catch (e) {
      const n = e instanceof MongoBulkWriteError ? e.insertedCount : 0
      throw n ? new Error(t('{n}개는 넣었고 {k}번째에서 멈췄어요: {error}', { n, k: n + 1, error: errorMessage(e) })) : e
    }
  }
  if (!isPlain(next)) throw new Error(t('문서는 { 필드: 값 } 모양이어야 해요.'))
  const { raw, doc } = await readOne(col, id)
  if (docText(doc) !== before) throw changed(doc._id)
  if (Buffer.compare(BSON.serialize(parseValue(before) as Document), raw) !== 0) throw new Error(t('잘못된 요청'))
  if (Object.hasOwn(next, '_id') && rowId(BSON.deserialize(BSON.serialize({ _id: next._id }), EXACT)._id) !== rowId(doc._id)) throw new Error(t('_id는 바꿀 수 없어요. 문서를 복제한 뒤 원래 문서를 지워 주세요.'))
  const { _id: _, ...rest } = next
  // Matches only if nothing in the document changed since it was read
  const r = await col.replaceOne({ _id: doc._id, $expr: { $eq: ['$$ROOT', { $literal: doc }] } }, rest)
  if (r.matchedCount !== 1) throw changed(doc._id)
  return 1
}

export async function collectionAction(db: Db, name: string, a: NosqlAction, dry: boolean): Promise<string[]> {
  // Creating one that exists is silently ignored by the server
  if (a.kind === 'create' && (await db.listCollections({ name }, { nameOnly: true }).toArray()).length) throw new Error(t('같은 이름의 컬렉션이 이미 있어요: {name}', { name }))
  const c = mongoCollection(name)
  const col = db.collection(name)
  const [text, run]: [string, () => Promise<unknown>] =
    a.kind === 'create' ? [`db.createCollection(${JSON.stringify(name)})`, () => db.createCollection(name)]
    : a.kind === 'rename' ? [`${c}.renameCollection(${JSON.stringify(a.name)})`, () => col.rename(a.name)]
    : a.kind === 'clear' ? [`${c}.deleteMany({})`, () => col.deleteMany({})]
    : a.kind === 'drop' ? [`${c}.drop()`, () => col.drop()]
    : (() => { throw new Error(t('이 DB에서는 쓸 수 없는 기능이에요')) })()
  if (!dry) await run()
  return [text]
}
