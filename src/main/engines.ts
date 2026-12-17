// On-demand DB engines (currently only DuckDB; its native files are large, so they are not bundled in the installer)
// Downloads a pinned npm package (.tgz), checks sha512, and extracts it into the app data folder; only the URL and hash hardcoded here are used
// No Electron: fetch is supplied by main.ts (net.fetch in the app, which follows the system proxy)
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { gunzipSync } from 'fflate'
import { t } from '../shared/i18n'
import type { EngineStatus } from '../shared/types'
import { errorMessage } from './errors'

export const DUCKDB_ENGINE = {
  /** Must match the @duckdb/node-api version in package.json (checked by test/stage33.test.ts) */
  version: '2.0.1-r.1',
  url: 'https://registry.npmjs.org/@duckdb/node-bindings-win32-x64/-/node-bindings-win32-x64-2.0.1-r.1.tgz',
  integrity: 'sha512-tIyo4NP52GhxRz5ReL9wy6JqcMNfsRr2mVOO40lsx9GB8jE1SRyXZEVFoIskQST8jTiSZV+ezLOPIof62Va/SA==',
  /** Download size (for the progress bar when the server omits it) */
  size: 20_726_172,
  files: ['duckdb.node', 'duckdb.dll', 'LICENSE'],
}

export type FetchFn = (url: string) => Promise<Response>

interface State {
  dir: string
  /** Outside the app (tests/dev) use node_modules directly */
  allowNodeModules: boolean
  progress: { done: number; total: number } | null
  error: string
  /** e2e only: alternate URL and hash */
  source: { url: string; integrity: string }
}

const state: State = { dir: '', allowNodeModules: true, progress: null, error: '', source: { url: DUCKDB_ENGINE.url, integrity: DUCKDB_ENGINE.integrity } }

declare global {
  // duckdb-binding.cjs, which replaces the bundled @duckdb/node-bindings, opens duckdb.node at this path
  var __dboardDuckdbBinding: string | undefined
}

/** main.ts supplies the app data folder; node_modules is then not used */
export function configureEngines(o: { dir: string; source?: { url: string; integrity: string } }) {
  state.dir = o.dir
  state.allowNodeModules = false
  if (o.source) state.source = o.source
  const file = engineFile()
  if (fs.existsSync(file)) globalThis.__dboardDuckdbBinding = file
}

const engineDir = () => path.join(state.dir, `duckdb-${DUCKDB_ENGINE.version}-win32-x64`)
const engineFile = () => path.join(engineDir(), 'duckdb.node')

export function duckdbReady(): boolean {
  if (state.allowNodeModules) return true
  return !!globalThis.__dboardDuckdbBinding
}

export function engineStatus(): EngineStatus {
  return {
    installed: duckdbReady(),
    version: DUCKDB_ENGINE.version.replace(/-r\.\d+$/, ''),
    size: DUCKDB_ENGINE.size,
    progress: state.progress,
    error: state.error,
  }
}

export function untar(tar: Uint8Array): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>()
  const text = (a: number, b: number) => Buffer.from(tar.subarray(a, b)).toString('utf8').replace(/\0.*$/s, '')
  let off = 0
  while (off + 512 <= tar.length) {
    const name = text(off, off + 100)
    if (!name) break
    const size = parseInt(text(off + 124, off + 136).trim() || '0', 8)
    const type = String.fromCharCode(tar[off + 156] || 48)
    const prefix = text(off + 257, off + 263) === 'ustar' ? text(off + 345, off + 500) : ''
    const full = prefix ? `${prefix}/${name}` : name
    const body = off + 512
    if (type === '0' || type === '\0') out.set(full, tar.subarray(body, body + size))
    off = body + Math.ceil(size / 512) * 512
  }
  return out
}

/** Verify the package and extract into the engine folder (via temp folder + rename so no half-extracted folder remains) */
export function installFromTgz(tgz: Uint8Array, integrity: string): string {
  const [algo, want] = integrity.split('-', 2)
  const got = crypto.createHash(algo).update(tgz).digest('base64')
  if (got !== want) throw new Error(t('받은 파일의 지문이 맞지 않아요. 중간에 바뀌었을 수 있어서 쓰지 않았어요.'))
  const files = untar(gunzipSync(tgz))
  const dir = engineDir()
  const tmp = `${dir}.tmp-${process.pid}-${Date.now()}`
  fs.mkdirSync(tmp, { recursive: true })
  try {
    for (const f of DUCKDB_ENGINE.files) {
      const data = files.get('package/' + f)
      if (!data) throw new Error(t('받은 파일에 {name}이(가) 없어요', { name: f }))
      fs.writeFileSync(path.join(tmp, f), data)
    }
    fs.rmSync(dir, { recursive: true, force: true })
    fs.renameSync(tmp, dir)
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true })
    throw e
  }
  return path.join(dir, 'duckdb.node')
}

let installing: Promise<void> | null = null

export function installDuckdb(fetchFn: FetchFn): Promise<void> {
  if (duckdbReady()) return Promise.resolve()
  if (!state.dir) return Promise.reject(new Error(t('엔진 폴더가 정해지지 않았어요')))
  installing ??= (async () => {
    state.error = ''
    state.progress = { done: 0, total: DUCKDB_ENGINE.size }
    try {
      const res = await fetchFn(state.source.url)
      if (!res.ok || !res.body) throw new Error(t('내려받지 못했어요 (HTTP {status})', { status: res.status }))
      const total = Number(res.headers.get('content-length')) || DUCKDB_ENGINE.size
      state.progress = { done: 0, total }
      const parts: Uint8Array[] = []
      let done = 0
      const reader = res.body.getReader()
      for (;;) {
        const { done: end, value } = await reader.read()
        if (end) break
        parts.push(value)
        done += value.length
        state.progress = { done, total: Math.max(total, done) }
      }
      const all = new Uint8Array(done)
      let at = 0
      for (const p of parts) {
        all.set(p, at)
        at += p.length
      }
      globalThis.__dboardDuckdbBinding = installFromTgz(all, state.source.integrity)
    } catch (e) {
      state.error = errorMessage(e)
      throw e
    } finally {
      state.progress = null
      installing = null
    }
  })()
  return installing
}
