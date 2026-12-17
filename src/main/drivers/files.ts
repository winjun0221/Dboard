// Files as a DB: CSV/TSV/Parquet/JSON/Excel in a folder (or a single file) appear as views in a DuckDB in-memory DB (query, join, move to other DBs via SQL)
// Connections share one in-memory instance; objects (explorer refresh) rescans the folder and rebuilds views only for new or changed files
// Non-UTF-8 CSV (EUC-KR) and Excel cannot be read by DuckDB directly, so they are converted to UTF-8 CSV in a temp folder (removed when the instance closes)
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { csvLine, decodeText, detectEncoding } from '../../shared/csv'
import { literal, quoteIdent } from '../../shared/dialect'
import { t } from '../../shared/i18n'
import { readJson, readXlsx } from '../tabular'
import type { DriverModule, Session } from './base'
import { acquire, duckdbDriver, duckError, duckInstanceKeys, DuckSession, loadApi } from './duckdb'

export const FILE_EXTS = ['csv', 'tsv', 'txt', 'parquet', 'json', 'jsonl', 'ndjson', 'xlsx'] as const

interface FilesState {
  root: string
  tmp: string
  /** File to [view name, mtime] */
  seen: Map<string, { name: string; mtime: number }>
}

const states = new Map<string, FilesState>()

/** Table name from the file name (no extension): letters, digits and _ only; duplicates get _2 */
export function tableNameOf(file: string, used: Set<string>): string {
  const base = path.basename(file).replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N}_]+/gu, '_').replace(/^_+|_+$/g, '') || 'file'
  let name = /^\d/.test(base) ? '_' + base : base
  for (let i = 2; used.has(name.toLowerCase()); i++) name = `${base}_${i}`
  used.add(name.toLowerCase())
  return name
}

export function listDataFiles(root: string): string[] {
  let st: fs.Stats
  try {
    st = fs.statSync(root)
  } catch {
    throw new Error(t('폴더나 파일을 찾지 못했어요: {path}', { path: root }))
  }
  const ok = (f: string) => (FILE_EXTS as readonly string[]).includes(path.extname(f).slice(1).toLowerCase())
  if (st.isFile()) return ok(root) ? [root] : []
  return fs.readdirSync(root).filter((f) => !f.startsWith('~$') && ok(f)).sort().map((f) => path.join(root, f)).filter((f) => fs.statSync(f).isFile())
}

/** SELECT that reads one file (non-UTF-8 or Excel go through a temp CSV) */
function sourceOf(file: string, tmp: string): string {
  const ext = path.extname(file).slice(1).toLowerCase()
  if (ext === 'parquet') return `SELECT * FROM read_parquet(${literal('duckdb', file)})`
  if (ext === 'json' || ext === 'jsonl' || ext === 'ndjson') {
    const bytes = fs.readFileSync(file)
    if (detectEncoding(bytes) === 'utf8') return `SELECT * FROM read_json_auto(${literal('duckdb', file)})`
    const tb = readJson(bytes, true)
    return csvSource(tb.headers, tb.rows, file, tmp)
  }
  if (ext === 'xlsx') {
    const tb = readXlsx(fs.readFileSync(file), 0, true)
    return csvSource(tb.headers, tb.rows, file, tmp)
  }
  const head = fs.readFileSync(file).subarray(0, 1 << 20)
  if (detectEncoding(head) === 'utf8') return `SELECT * FROM read_csv_auto(${literal('duckdb', file)}, header = true, sample_size = 20000)`
  const text = decodeText(fs.readFileSync(file), 'euc-kr')
  const out = path.join(tmp, `${path.basename(file)}.${Date.now()}.utf8.csv`)
  fs.writeFileSync(out, text)
  return `SELECT * FROM read_csv_auto(${literal('duckdb', out)}, header = true, sample_size = 20000)`
}

function csvSource(headers: string[], rows: string[][], file: string, tmp: string): string {
  const out = path.join(tmp, `${path.basename(file)}.${Date.now()}.csv`)
  const names = headers.map((h, i) => h || `column${i + 1}`)
  fs.writeFileSync(out, [csvLine(names, ','), ...rows.map((r) => csvLine(r, ','))].join('\n') + '\n')
  return `SELECT * FROM read_csv_auto(${literal('duckdb', out)}, header = true, sample_size = -1)`
}

/** Rescan: (re)create views for new/changed files, drop views for removed files; returns the reasons for failed files */
export async function syncFiles(s: Session, st: FilesState): Promise<string[]> {
  const files = listDataFiles(st.root)
  const errors: string[] = []
  const used = new Set<string>()
  for (const [f, x] of st.seen) if (files.includes(f)) used.add(x.name.toLowerCase())
  for (const f of files) {
    const mtime = fs.statSync(f).mtimeMs
    const old = st.seen.get(f)
    if (old && old.mtime === mtime) continue
    const name = old?.name ?? tableNameOf(f, used)
    try {
      await s.exec(`CREATE OR REPLACE VIEW ${quoteIdent('duckdb', name)} AS ${sourceOf(f, st.tmp)}`)
      await s.exec(`COMMENT ON VIEW ${quoteIdent('duckdb', name)} IS ${literal('duckdb', f)}`).catch(() => undefined)
      st.seen.set(f, { name, mtime })
    } catch (e) {
      errors.push(`${path.basename(f)}: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`)
    }
  }
  for (const [f, x] of [...st.seen]) {
    if (files.includes(f)) continue
    await s.exec(`DROP VIEW IF EXISTS ${quoteIdent('duckdb', x.name)}`).catch(() => undefined)
    st.seen.delete(f)
  }
  return errors
}

const keyOf = (root: string) => path.resolve(root).toLowerCase()
const stateOf = (s: Session) => (s as DuckSession & { filesState?: FilesState }).filesState

export const filesDriver: DriverModule = {
  ...duckdbDriver,
  defaultDatabase: () => 'memory',

  async open(o) {
    const api = await loadApi()
    const root = o.config.file
    const key = keyOf(root)
    const { inst, release } = await acquire(api, '', false, key)
    let st = states.get(key)
    if (!st) {
      st = { root, tmp: fs.mkdtempSync(path.join(os.tmpdir(), 'dboard-files-')), seen: new Map() }
      states.set(key, st)
    }
    const state = st
    // When the last connection closes the in-memory DB disappears, so forget the state to rebuild next time
    const releaseAll = () => {
      release()
      if (!duckInstanceKeys().has(`memory|${key}`)) {
        states.delete(key)
        fs.rmSync(state.tmp, { recursive: true, force: true })
      }
    }
    let conn
    try {
      conn = await inst.connect()
    } catch (e) {
      releaseAll()
      throw duckError(e)
    }
    const s = new DuckSession(api, conn, releaseAll, 'memory') as DuckSession & { filesState?: FilesState }
    s.filesState = state
    try {
      if (!state.seen.size) {
        const errors = await syncFiles(s, state)
        if (errors.length && !state.seen.size) throw new Error(t('읽을 수 있는 파일이 없어요.\n{errors}', { errors: errors.join('\n') }))
      }
    } catch (e) {
      await s.close()
      throw e
    }
    return s
  },

  async version(s) {
    const r = await s.query('SELECT version()')
    return t('파일 (DuckDB {v})', { v: String(r.rows[0]?.[0] ?? '').replace(/^v/, '') })
  },

  // Rescan the folder on explorer refresh (view comment = source file path)
  async objects(s, db, schema, o) {
    const st = stateOf(s)
    if (st) await syncFiles(s, st)
    return duckdbDriver.objects(s, db, schema, o)
  },
}
