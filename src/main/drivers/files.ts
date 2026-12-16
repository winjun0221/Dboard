// 파일을 DB처럼: 폴더(또는 파일 하나)의 CSV·TSV·Parquet·JSON·엑셀을 DuckDB 메모리 DB의 뷰로 보여 준다 (SQL로 조회·조인·다른 DB로 옮기기).
// 접속마다 메모리 인스턴스 하나를 연결들이 나눠 쓰고, 탐색기를 새로 고칠 때(objects) 폴더를 다시 훑어 새 파일·바뀐 파일만 뷰를 다시 만든다.
// UTF-8이 아닌 CSV(EUC-KR)와 엑셀은 DuckDB가 바로 못 읽어서 임시 폴더에 UTF-8 CSV로 바꿔 둔다 (인스턴스를 닫을 때 지움).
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
  /** 파일 → [뷰 이름, 수정 시각] */
  seen: Map<string, { name: string; mtime: number }>
}

const states = new Map<string, FilesState>()

/** 표 이름: 파일 이름(확장자 빼고)에서 글자·숫자·_만, 겹치면 _2 */
export function tableNameOf(file: string, used: Set<string>): string {
  const base = path.basename(file).replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N}_]+/gu, '_').replace(/^_+|_+$/g, '') || 'file'
  let name = /^\d/.test(base) ? '_' + base : base
  for (let i = 2; used.has(name.toLowerCase()); i++) name = `${base}_${i}`
  used.add(name.toLowerCase())
  return name
}

/** 폴더 안(하위 폴더 빼고)의 읽을 수 있는 파일, 또는 파일 하나 */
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

/** 파일 하나 → 그 파일을 읽는 SELECT (UTF-8이 아니거나 엑셀이면 임시 CSV로 바꾼 뒤) */
function sourceOf(file: string, tmp: string): string {
  const ext = path.extname(file).slice(1).toLowerCase()
  if (ext === 'parquet') return `SELECT * FROM read_parquet(${literal('duckdb', file)})`
  if (ext === 'json' || ext === 'jsonl' || ext === 'ndjson') {
    const bytes = fs.readFileSync(file)
    if (detectEncoding(bytes) === 'utf8') return `SELECT * FROM read_json_auto(${literal('duckdb', file)})`
    // EUC-KR JSON: 객체 배열로 읽어 CSV로
    const tb = readJson(bytes, true)
    return csvSource(tb.headers, tb.rows, file, tmp)
  }
  if (ext === 'xlsx') {
    const tb = readXlsx(fs.readFileSync(file), 0, true)
    return csvSource(tb.headers, tb.rows, file, tmp)
  }
  // CSV·TSV·TXT: UTF-8이면 그대로, 아니면 UTF-8로 바꿔서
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

/** 폴더를 다시 훑어 새 파일·바뀐 파일은 뷰를 (다시) 만들고, 없어진 파일의 뷰는 지운다. 실패한 파일은 이유를 모아 돌려준다 */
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
    // 마지막 연결이 닫히면 메모리 DB가 사라지니 다음에 다시 만들게 기억도 지운다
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

  // 탐색기를 새로 고칠 때 폴더를 다시 훑는다 (뷰 설명 = 원본 파일 경로)
  async objects(s, db, schema, o) {
    const st = stateOf(s)
    if (st) await syncFiles(s, st)
    return duckdbDriver.objects(s, db, schema, o)
  },
}
