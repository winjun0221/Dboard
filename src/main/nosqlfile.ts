// Files into MongoDB collections and Redis (no Electron, so tests use it directly). Export is on DriverModule.nosql
import fs from 'node:fs'
import path from 'node:path'
import { decodeText, detectEncoding } from '../shared/csv'
import { t } from '../shared/i18n'
import { IMPORT_KINDS } from '../shared/nosql'
import type { CsvReadOptions, NosqlFile, NosqlImport, NosqlLoaded, TableRef } from '../shared/types'
import type { Live } from './conn'
import { docText, fieldKinds, guessKind, loadDocs, parseDocs, rowsToDocs } from './drivers/mongo-file'
import type { MongoSession } from './drivers/mongodb'
import type { RedisSession } from './drivers/redis'
import { isKeysFile, loadKeys, parseKeys, rowsToKeys } from './drivers/redis-file'
import { text } from './drivers/redis-values'
import { MAX_CSV, readTable } from './ops'

const isJson = (file: string) => ['.json', '.jsonl', '.ndjson'].includes(path.extname(file).toLowerCase())

function readText(file: string): string {
  if (fs.statSync(file).size > MAX_CSV) throw new Error(t('CSV 파일이 너무 커요 (512MB까지)'))
  const bytes = fs.readFileSync(file)
  return decodeText(bytes, detectEncoding(bytes)).replace(/^\uFEFF/, '')
}

/** Entries of a file written by "export keys", null for any other file */
function keysOf(file: string) {
  if (!isJson(file)) return null
  let v: unknown
  try {
    v = JSON.parse(readText(file))
  } catch {
    return null
  }
  return isKeysFile(v) ? parseKeys(v) : null
}

const table = (file: string, o: CsvReadOptions) => {
  const r = readTable(file, o)
  return { ...r, rows: r.rows.filter((row) => row.some((v) => v !== '')) }
}

const collection = async (live: Live, ref: TableRef) => ((await live.metaSession(ref.db)) as MongoSession).client.db(ref.db).collection(ref.table)

export async function previewNosql(live: Live, ref: TableRef, file: string, o: CsvReadOptions): Promise<NosqlFile> {
  const about = { name: path.basename(file), format: 'json' as const, encoding: 'utf8' as const, delimiter: ',' as const, headers: [], kinds: [], rows: [] }
  const short = (s: string) => (s.length > 200 ? s.slice(0, 200) + '…' : s)
  const mongo = live.mod.dialect === 'mongodb'
  if (mongo && isJson(file)) {
    const docs = parseDocs(readText(file))
    return { ...about, shape: 'docs', total: docs.length, sample: docs.slice(0, 20).map((d) => short(docText(d))) }
  }
  const keys = mongo ? null : keysOf(file)
  if (keys) return { ...about, shape: 'keys', total: keys.length, sample: keys.slice(0, 20).map((k) => short(`${text(k.key)} · ${k.type}`)) }
  const r = table(file, o)
  const known = mongo && ref.table ? await fieldKinds(await collection(live, ref)) : {}
  const kinds = mongo ? r.headers.map((h, i) => (IMPORT_KINDS.includes(known[h] as never) ? known[h] : guessKind(r.rows.map((row) => row[i] ?? '')))) : []
  return { ...about, format: r.format, shape: 'rows', total: r.rows.length, sample: [], ...(r.sheets ? { sheets: r.sheets } : {}), encoding: r.encoding, delimiter: r.delimiter, headers: r.headers, kinds, rows: r.rows.slice(0, 50) }
}

export async function importNosql(live: Live, ref: TableRef, file: string, o: NosqlImport): Promise<NosqlLoaded> {
  if (live.mod.dialect === 'mongodb') {
    const docs = isJson(file) ? parseDocs(readText(file)) : rowsToDocs(table(file, o.read).rows, o.fields, o.skipEmpty)
    return loadDocs(await collection(live, ref), docs, o.same)
  }
  const keys = keysOf(file) ?? rowsToKeys(table(file, o.read).rows, o.keys, o.fields.map((f) => f?.name ?? null), o.skipEmpty)
  return loadKeys((await live.metaSession(ref.db)) as RedisSession, keys, o.same)
}
