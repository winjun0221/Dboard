// MongoDB collections to files and back. JSON keeps BSON types as Extended JSON; tables (CSV …) hold top-level fields as text
import { BSON, Double, Int32, Long, MongoBulkWriteError, Timestamp, type AnyBulkWriteOperation, type Collection, type Document, type Sort } from 'mongodb'
import { t } from '../../shared/i18n'
import type { CsvWriteOptions, NosqlFields, NosqlLoaded, SameKey } from '../../shared/types'
import { errorMessage } from '../errors'
import { writeExport, writeJsonLines } from '../export'
import { EXACT, fromText, isPlain, valueText } from './mongo-edit'
import { bsonType, docCell } from './mongo-values'

const READ = 500
const WRITE = 1000

/** Extended JSON where plain numbers and dates stay readable, unless they would come back as another type */
export function ejson(v: unknown): string {
  if (v === null || v === undefined) return 'null'
  if (typeof v === 'string' || typeof v === 'boolean') return JSON.stringify(v)
  if (v instanceof Int32) return String(v.valueOf())
  if (v instanceof Double && Number.isFinite(v.valueOf()) && !Number.isInteger(v.valueOf())) return JSON.stringify(v.valueOf())
  // Timestamp extends Long
  if (v instanceof Long && !(v instanceof Timestamp)) {
    const n = v.toNumber()
    return Number.isSafeInteger(n) && (n > 2147483647 || n < -2147483648) ? String(n) : `{"$numberLong":"${v.toString()}"}`
  }
  if (v instanceof Date) return BSON.EJSON.stringify(v as never, { relaxed: true })
  if (Array.isArray(v)) return `[${v.map(ejson).join(',')}]`
  if (isPlain(v)) return `{${Object.keys(v).map((k) => `${JSON.stringify(k)}:${ejson(v[k])}`).join(',')}}`
  return BSON.EJSON.stringify(v as never, { relaxed: false })
}

async function batches(cur: AsyncIterable<Document>, onDocs: (docs: Document[]) => Promise<void>): Promise<number> {
  let n = 0
  let docs: Document[] = []
  const flush = async () => {
    n += docs.length
    await onDocs(docs)
    docs = []
  }
  for await (const d of cur) {
    docs.push(d)
    if (docs.length >= READ) await flush()
  }
  if (docs.length) await flush()
  return n
}

export async function exportCollection(col: Collection, filter: Document, sort: Document, file: string, o: CsvWriteOptions): Promise<number> {
  const find = () => {
    const cur = col.find(filter, EXACT)
    return Object.keys(sort).length ? cur.sort(sort as Sort).allowDiskUse(true) : cur
  }
  if (o.format === 'json') return writeJsonLines(file, (onLines) => batches(find(), (docs) => onLines(docs.map(ejson))))
  // Fields can appear in any document, so all of them are read once for the names
  const names = new Set(['_id'])
  let hasId = false
  await batches(col.find(filter), async (docs) => {
    for (const d of docs) {
      hasId ||= Object.hasOwn(d, '_id')
      for (const k of Object.keys(d)) names.add(k)
    }
  })
  if (!hasId) names.delete('_id')
  const list = [...names]
  return writeExport(file, { ...o, dialect: 'mongodb' }, (onColumns, onRows) => {
    onColumns(list)
    return batches(find(), (docs) => onRows(docs.map((d) => list.map((k) => (Object.hasOwn(d, k) ? docCell(d[k], Infinity) : null)))))
  })
}

/** Documents of a JSON file: an array, one document, or one per line (mongoexport) */
export function parseDocs(text: string): Document[] {
  const read = (s: string) => BSON.EJSON.parse(s, { relaxed: false }) as unknown
  let list: unknown[]
  try {
    const v = read(text)
    list = Array.isArray(v) ? v : [v]
  } catch (e) {
    const lines = text.split(/\r?\n/)
    const first = lines.findIndex((x) => x.trim())
    // Not one document per line either: the error of the whole file says more
    const whole = (first < 0 || !/^\s*\{.*\}\s*,?\s*$/.test(lines[first])) as boolean
    if (whole) throw new Error(t('JSON 파일을 읽지 못했어요') + `\n${errorMessage(e)}`)
    list = lines.flatMap((x, i) => {
      if (!x.trim()) return []
      try {
        return [read(x)]
      } catch (err) {
        throw new Error(t('{line}번째 줄을 읽지 못했어요: {error}', { line: i + 1, error: errorMessage(err) }))
      }
    })
  }
  const bad = list.findIndex((x) => !isPlain(x))
  if (bad >= 0) throw new Error(t('{n}번째 항목이 문서({ … })가 아니에요', { n: bad + 1 }))
  return list as Document[]
}

export const docText = (d: Document) => valueText(d)

/** Type for a column of text, only where every value reads back unchanged ("007" stays text) */
export function guessKind(values: string[]): string {
  const list = values.filter((v) => v !== '')
  const all = (re: RegExp) => list.length > 0 && list.every((v) => re.test(v))
  if (all(/^(0|-?[1-9]\d{0,17})$/)) return 'int'
  if (all(/^-?(0|[1-9]\d*)(\.\d+)?$/) && list.every((v) => v.replace(/[-.]/g, '').length <= 15)) return 'double'
  if (all(/^(true|false)$/)) return 'bool'
  if (all(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$/)) return 'date'
  if (all(/^[0-9a-f]{24}$/)) return 'objectId'
  if (all(/^\s*[[{]/) && list.every((v) => { try { JSON.parse(v); return true } catch { return false } })) return 'json'
  return 'string'
}

/** "a.b" puts the value in a nested document */
function put(doc: Document, name: string, v: unknown) {
  const parts = name.split('.')
  let o = doc
  for (const [i, p] of parts.entries()) {
    if (!p || p === '__proto__' || p.startsWith('$')) throw new Error(t('쓸 수 없는 필드 이름이에요: {name}', { name }))
    const last = i === parts.length - 1
    if (last ? Object.hasOwn(o, p) : Object.hasOwn(o, p) && !isPlain(o[p])) throw new Error(t('필드 이름이 서로 겹쳐요: {name}', { name }))
    if (last) o[p] = v
    else o = o[p] ??= {}
  }
}

export function rowsToDocs(rows: string[][], fields: NosqlFields, skipEmpty: boolean): Document[] {
  const picks = fields.map((f, i) => ({ f, i })).filter((x): x is { f: NonNullable<NosqlFields[number]>; i: number } => !!x.f?.name.trim())
  if (!picks.length) throw new Error(t('넣을 열을 하나 이상 골라 주세요'))
  return rows.map((row, r) => {
    const doc: Document = {}
    for (const { f, i } of picks) {
      const text = row[i] ?? ''
      const name = f.name.trim()
      if (text === '' && skipEmpty) continue
      let v: unknown
      if (f.kind === 'string') v = text
      else if (text.trim() === '') v = null
      else {
        try {
          v = f.kind === 'json' ? BSON.EJSON.parse(text, { relaxed: false }) : fromText(text, f.kind, name)
        } catch {
          throw new Error(t('{n}번째 행의 "{field}" 값을 {kind}(으)로 바꿀 수 없어서 하나도 넣지 않았어요: {text}', { n: r + 1, field: name, kind: f.kind, text: text.slice(0, 60) }))
        }
      }
      put(doc, name, v)
    }
    return doc
  })
}

const sameId = (e: { code?: unknown; err?: { op?: unknown }; errmsg?: string }) => e.code === 11000 && /index: _id_( |$)/.test(e.errmsg ?? '')

export async function loadDocs(col: Collection, docs: Document[], same: SameKey): Promise<NosqlLoaded> {
  const out: NosqlLoaded = { done: 0, skipped: 0 }
  for (let i = 0; i < docs.length; i += WRITE) {
    const part = docs.slice(i, i + WRITE)
    const ops = part.map((d): AnyBulkWriteOperation => (same === 'replace' && Object.hasOwn(d, '_id') ? { replaceOne: { filter: { _id: { $eq: d._id } }, replacement: d, upsert: true } } : { insertOne: { document: d } }))
    try {
      await col.bulkWrite(ops, { ordered: same !== 'skip', ignoreUndefined: true })
      out.done += part.length
    } catch (e) {
      const errors = e instanceof MongoBulkWriteError ? [e.writeErrors].flat() : []
      const other = errors.find((x) => !(same === 'skip' && sameId(x)))
      if (e instanceof MongoBulkWriteError) out.done += e.insertedCount + e.matchedCount + e.upsertedCount
      if (errors.length && !other) {
        out.skipped += errors.length
        continue
      }
      const at = other ? t('{n}번째 문서', { n: i + other.index + 1 }) + ': ' : ''
      throw new Error(t('{n}개를 넣은 뒤 멈췄어요 (이미 넣은 문서는 남아 있어요).', { n: out.done }) + `\n${at}${other?.errmsg ?? errorMessage(e)}`)
    }
  }
  return out
}

/** Types the existing documents use, by field */
export async function fieldKinds(col: Collection): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const d of await col.find({}, EXACT).limit(100).toArray())
    for (const k of Object.keys(d)) {
      const kind = bsonType(d[k])
      if (kind !== 'null') out[k] ??= kind === 'object' || kind === 'array' ? 'json' : kind
    }
  return out
}
