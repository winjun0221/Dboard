// Electron main process: window, IPC with the renderer, app settings, file open/save dialogs
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeTheme, net, Notification, safeStorage, shell, type IpcMainInvokeEvent } from 'electron'
import { configureEngines, engineStatus, installDuckdb } from './engines'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { resolveLang, setLang, t } from '../shared/i18n'
import { features } from '../shared/features'
import { isReadOnlyQuery, splitSql } from '../shared/sql'
import { decodeText, detectEncoding } from '../shared/csv'
import { API_METHODS, dialectOf, EXTRA_KINDS, isFileDriver, needsPassword, type Api, type AppSettings, type ScriptEntry, type SqlFile, type ConnectionConfig, type SecretName, type SecretsInput, type MaintResult, type SavedTask, type StatementResult, type TaskRun, taskConns } from '../shared/types'
import { dueInBackground, nextRun } from '../shared/schedule'
import { maintenanceOps, maintenanceSql } from '../shared/maintenance'
import { applyDiff, compareData, diffSql, type DataDiff } from './datacompare'
import { readSshConfigHosts } from './sshconfig'
import { MasterLock } from './master'
import { entryName, inBackground, SCHEDULED_ARG, schtasks, WinSchedule } from './winsched'
import { insertFake, previewFake } from './fakedata'
import { Manager, type Resolved } from './conn'
import { DashSessions } from './dashboard'
import { DASH_FILE, MAX_DASHBOARDS, toDashFile } from '../shared/dashboard'
import { setSqliteWorkerCode } from './drivers/sqlite'
import { forgetEntraLogins, setBrowserOpener, setTokenVault } from './drivers/mssql-auth'
import { setSspiBindingPath } from './drivers/sspi'
import {
  allowFile, checkBool, checkCell, checkChanges, checkResultChanges, checkConfig, checkCsvRead, checkCsvWrite, checkDataQuery, checkDumpObjects, checkDumpOptions, checkId, checkImport, checkInt,
  checkFakeSpec, checkTask, checkDashboard, checkDashboards, checkDashFile, checkName, checkNosqlAction, checkNosqlChanges, checkNosqlImport, checkObject, checkOneOf, checkPickedFile, checkPlace, checkRef, checkRowId, checkSecrets, checkSort, checkSql, checkTabKey, checkTemplates, checkText, checkUserAction, validateForConnect,
} from './guard'
import * as dump from './dump'
import { compareSchemas } from './compare'
import { asScript } from '../shared/comparecode'
import { erModel } from './er'
import { transferData } from './transfer'
import * as search from './search'
import { userSql } from '../shared/users'
import { checkStatements, explain, explainActual } from './explain'
import { EXTENSIONS } from './export'
import * as ops from './ops'
import { importNosql, previewNosql } from './nosqlfile'
import { replaceFile, runSqlTask } from './sqltask'
import { applyResultEdits, rerunResult, resultSource } from './resultedit'
import { Store } from './store'
import { keyNeedsPassphrase } from './tunnel'
import * as updater from './updater'
import { errorMessage } from './errors'

const DEV_URL = process.env.VITE_DEV_SERVER_URL
let win: BrowserWindow | null = null

// Tests (scripts/e2e.mjs) use a separate settings folder so the user's connections and settings stay untouched
if (process.env.DBOARD_USER_DATA) app.setPath('userData', process.env.DBOARD_USER_DATA)
// e2e: keep drawing (requestAnimationFrame) when covered by other windows, so drag auto-scroll and tooltip tests stay stable
const E2E = process.env.DBOARD_E2E === '1'
if (E2E) app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')
const FORCED_THEME = process.env.DBOARD_THEME === 'dark' || process.env.DBOARD_THEME === 'light' ? process.env.DBOARD_THEME : null

// Single instance only: focus the existing window and exit this process.
// Two instances block update install and overwrite each other's connection file (the lock is per settings folder)
const firstInstance = app.requestSingleInstanceLock()
if (!firstInstance) app.quit()
/** Started by Windows Task Scheduler while the app was closed: no window, run what is due and quit */
let headless = process.argv.includes(SCHEDULED_ARG)
app.on('second-instance', (_e, argv) => {
  // The open app runs its own schedule
  if (argv.includes(SCHEDULED_ARG)) return
  if (headless) return openApp()
  if (!win) return
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
})

// Windows: encrypted with DPAPI (current user's key); can't be decrypted by other users or PCs.
// With a master password enabled, one more layer on top (master.ts)
const master = new MasterLock(app.getPath('userData'), {
  available: () => safeStorage.isEncryptionAvailable(),
  encrypt: (s) => safeStorage.encryptString(s).toString('base64'),
  decrypt: (s) => safeStorage.decryptString(Buffer.from(s, 'base64')),
})
const store = new Store(app.getPath('userData'), master.crypto)

// Remembered Entra ID browser logins (SQL Server): stored in the entra folder under app data with the same encryption as saved passwords (DPAPI, master password)
const entraDir = () => path.join(app.getPath('userData'), 'entra')
setTokenVault({
  read: (name) => {
    try {
      return master.crypto.decrypt(fs.readFileSync(path.join(entraDir(), name + '.bin'), 'utf8'))
    } catch {
      return null
    }
  },
  write: (name, data) => {
    const f = path.join(entraDir(), name + '.bin')
    if (data === null) return fs.rmSync(f, { force: true })
    fs.mkdirSync(entraDir(), { recursive: true })
    fs.writeFileSync(f + '.tmp', master.crypto.encrypt(data))
    fs.renameSync(f + '.tmp', f)
  },
  clear: () => fs.rmSync(entraDir(), { recursive: true, force: true }),
})

const winSchedule = new WinSchedule({
  stateFile: path.join(app.getPath('userData'), 'winschedule.txt'),
  // The portable app runs from a temporary folder, so point at the file the user starts
  command: { file: process.env.PORTABLE_EXECUTABLE_FILE || process.execPath, args: (app.isPackaged ? '' : `"${app.getAppPath()}" `) + SCHEDULED_ARG },
  user: `${process.env.USERDOMAIN ? process.env.USERDOMAIN + '\\' : ''}${os.userInfo().username}`,
  name: entryName(),
  // e2e never touches the real Task Scheduler
  run: E2E ? async (args) => fs.appendFileSync(path.join(app.getPath('userData'), 'schtasks.log'), JSON.stringify([...args, ...(args.includes('/XML') ? [fs.readFileSync(args[args.indexOf('/XML') + 1], 'utf16le')] : [])]) + '\n') : schtasks,
})
let backgroundError: string | null = null

/** Saved passwords can't be read without the master password, so nothing runs in the background while one is set */
async function syncBackground(verify = false): Promise<void> {
  if (process.platform !== 'win32') return
  try {
    await winSchedule.sync(master.enabled() ? [] : store.tasks(), verify)
    backgroundError = null
  } catch (e) {
    backgroundError = t('Windows 작업 스케줄러에 등록하지 못했어요: {msg}', { msg: errorMessage(e) })
    throw new Error(backgroundError)
  }
}

const hostKeys = store.hostKeys()
const manager = new Manager(hostKeys)
const dash = new DashSessions(manager)

const DEFAULT_SETTINGS: AppSettings = { theme: 'system', language: 'auto', zoom: 0, autoUpdate: true, maxRows: 500, pageSize: 200, editorFontSize: 13, confirmDangerous: true, queryParams: true, templates: [], autoLockMinutes: 0 }

function normalizeSettings(v: unknown): AppSettings {
  const o = typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {}
  const num = (x: unknown, min: number, max: number, d: number) => (typeof x === 'number' && Number.isFinite(x) ? Math.min(max, Math.max(min, Math.round(x))) : d)
  return {
    theme: o.theme === 'light' || o.theme === 'dark' ? o.theme : 'system',
    language: o.language === 'ko' || o.language === 'en' ? o.language : 'auto',
    zoom: typeof o.zoom === 'number' && o.zoom >= 0.8 && o.zoom <= 1.75 ? Math.round(o.zoom * 100) / 100 : 0,
    autoUpdate: o.autoUpdate !== false,
    maxRows: num(o.maxRows, 10, 100_000, DEFAULT_SETTINGS.maxRows),
    pageSize: num(o.pageSize, 10, 10_000, DEFAULT_SETTINGS.pageSize),
    editorFontSize: num(o.editorFontSize, 10, 24, DEFAULT_SETTINGS.editorFontSize),
    confirmDangerous: o.confirmDangerous !== false,
    queryParams: o.queryParams !== false,
    templates: checkTemplates(o.templates),
    autoLockMinutes: num(o.autoLockMinutes, 0, 240, 0),
  }
}

const readSettings = () => normalizeSettings(store.readJson('settings.json', DEFAULT_SETTINGS))

function applyTheme(s: AppSettings) {
  nativeTheme.themeSource = FORCED_THEME ?? s.theme
}

// Auto zoom: layout is designed for 1440px width; a larger window grows zoom by only half the extra width (1920px ≈ 115%, max 125%)

const BASE_WIDTH = 1440
const ZOOM_STEPS = [0.8, 0.9, 1, 1.1, 1.25, 1.4, 1.5, 1.75]
let zoomSetting = 0

const autoZoom = (width: number) => Math.min(1.25, Math.max(1, Math.round((1 + (width / BASE_WIDTH - 1) * 0.5) * 20) / 20))

function applyZoom() {
  if (!win || win.isDestroyed()) return
  const z = zoomSetting > 0 ? zoomSetting : autoZoom(win.getContentBounds().width)
  win.webContents.setZoomFactor(z)
  applyTitleBar(z)
}

// Frameless window: the renderer draws the title bar (menu), and Windows draws only the minimize/maximize/close buttons on the right.
// Colors match --chrome and --text-2 in styles.css; height is .titlebar (36px) × zoom

const TITLE_H = 36
const CHROME = { light: { color: '#e9ebef', symbolColor: '#3d4451' }, dark: { color: '#1a1b1e', symbolColor: '#c3c7ce' } }

function titleBarOverlay(zoom: number) {
  return { ...CHROME[nativeTheme.shouldUseDarkColors ? 'dark' : 'light'], height: Math.round(TITLE_H * zoom) }
}

function applyTitleBar(zoom = win?.webContents.getZoomFactor() ?? 1) {
  if (!win || win.isDestroyed()) return
  try {
    win.setTitleBarOverlay(titleBarOverlay(zoom))
  } catch {
    // Unsupported environment
  }
}

function setZoom(z: number) {
  const next = normalizeSettings({ ...readSettings(), zoom: z })
  store.writeJson('settings.json', next)
  zoomSetting = next.zoom
  applyZoom()
}

function zoomStep(dir: 1 | -1) {
  if (!win) return
  const cur = win.webContents.getZoomFactor()
  const next = dir > 0 ? ZOOM_STEPS.find((z) => z > cur + 0.001) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1] : [...ZOOM_STEPS].reverse().find((z) => z < cur - 0.001) ?? ZOOM_STEPS[0]
  setZoom(next)
}

function pemEncrypted(file: string): boolean {
  if (!file) return false
  try {
    return /ENCRYPTED/.test(fs.readFileSync(file, 'latin1').slice(0, 4096))
  } catch {
    return false
  }
}

/** Saved secrets + values prompted this time; names missing ones in need */
function resolve(config: ConnectionConfig, saved: Partial<Record<SecretName, string>>, prompt: SecretsInput, strict: boolean): Resolved | { need: SecretName[] } {
  const need: SecretName[] = []
  const pick = (k: SecretName, required: boolean): string => {
    if (!required) return ''
    if (prompt[k] !== undefined) return prompt[k]!
    if (config.savePassword) return saved[k] ?? ''
    if (strict) need.push(k)
    return ''
  }
  const file = isFileDriver(config.driver)
  const ssh = config.ssh.enabled && !file
  // Ask only when the key file is passphrase-protected
  const phrase = (k: SecretName, keyFile: string) => (prompt[k] !== undefined || saved[k] !== undefined || keyNeedsPassphrase(keyFile) ? pick(k, true) : '')
  const proxy = !file && config.proxy && config.proxy.type !== 'none' && config.proxy.host ? config.proxy : null
  const ssl = !file && config.ssl !== 'off' ? config.sslFiles : undefined
  const sslKey = ssl?.wallet || ssl?.key || ''
  const r: Resolved = {
    config,
    password: pick('password', needsPassword(config)),
    // Jump hosts are asked in order starting from the one nearest this PC
    jumpSecrets: (ssh ? (config.ssh.jumps ?? []) : []).map((j) => ({
      password: pick(`jumpPassword:${j.id}`, j.auth === 'password'),
      passphrase: j.auth === 'key' ? phrase(`jumpPassphrase:${j.id}`, j.keyFile) : '',
    })),
    sshPassword: pick('sshPassword', ssh && config.ssh.auth === 'password'),
    sshPassphrase: ssh && config.ssh.auth === 'key' ? phrase('sshPassphrase', config.ssh.keyFile) : '',
    proxyPassword: pick('proxyPassword', !!proxy?.user),
    // Wallet/key passphrase: when saved or entered now, or when the key file is passphrase-protected
    sslPassphrase: sslKey && (prompt.sslPassphrase !== undefined || saved.sslPassphrase !== undefined || pemEncrypted(ssl?.wallet ? path.join(ssl.wallet, 'ewallet.pem') : (ssl?.key ?? ''))) ? pick('sslPassphrase', true) : '',
  }
  return need.length ? { need } : r
}

function checkConnId(v: unknown): string {
  const id = checkId(v)
  if (!store.has(id)) throw new Error(t('접속 정보를 찾지 못했어요'))
  return id
}

const metaOpts = (id: string) => ({ showSystem: manager.get(id).config.showSystem })

async function saveAs(title: string, defaultName: string, filters: Electron.FileFilter[]): Promise<string | null> {
  const safe = defaultName.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 150) || 'export'
  const r = await dialog.showSaveDialog(win!, { title, defaultPath: path.join(app.getPath('downloads'), safe), filters })
  return r.canceled || !r.filePath ? null : r.filePath
}

const CSV_FILTER = [{ name: 'CSV · Excel · JSON', extensions: ['csv', 'txt', 'tsv', 'xlsx', 'json'] }]
const EXPORT_FILTERS: Record<string, Electron.FileFilter[]> = {
  csv: CSV_FILTER,
  xlsx: [{ name: 'Excel', extensions: ['xlsx'] }],
  json: [{ name: 'JSON', extensions: ['json'] }],
  md: [{ name: 'Markdown', extensions: ['md'] }],
  sql: [{ name: 'SQL', extensions: ['sql'] }],
  html: [{ name: 'HTML', extensions: ['html', 'htm'] }],
  xml: [{ name: 'XML', extensions: ['xml'] }],
  txt: [{ name: t('글 (TXT)'), extensions: ['txt'] }],
}
const saveExport = (title: string, name: string, o: { format: keyof typeof EXTENSIONS }) => saveAs(title, `${name}.${EXTENSIONS[o.format]}`, EXPORT_FILTERS[o.format])

function checkWritable(id: string, what: string) {
  if (manager.get(id).config.readOnly === true) throw new Error(t('읽기 전용 접속이라 {what} 수 없어요', { what }))
}

async function nosqlTarget(id: unknown, ref: unknown, writes = false) {
  const cid = checkConnId(id)
  if (writes) checkWritable(cid, t('데이터를 고칠'))
  const live = manager.get(cid)
  const { nosql } = live.mod
  const unsupported = () => new Error(t('이 DB에서는 쓸 수 없는 기능이에요'))
  if (!nosql) throw unsupported()
  const r = checkRef(ref)
  return {
    live,
    nosql,
    r,
    s: await live.metaSession(r.db),
    doc: () => {
      if (!nosql.doc) throw unsupported()
      return nosql.doc
    },
  }
}

/** The editor connection a result came from, unless it could now see another table under the same name */
async function sameEditor(id: string, tabKey: string, place: number, manual?: boolean) {
  const s = await manager.existingEditor(tabKey, id)
  if (manual !== undefined) await s?.setManualCommit(manual)
  if (!s || s.place !== place) throw new Error(t('조회한 뒤 연결 상태가 바뀌어서 이 결과는 고칠 수 없어요. 쿼리를 다시 실행해 주세요.'))
  return s
}

/** Max cell size loaded for the value viewer (it is sent to the renderer) */
const VALUE_LIMIT = 16 * 1024 * 1024
const SQL_FILTER = [{ name: 'SQL', extensions: ['sql'] }]

// Only files in the scripts folder (Scripts under app data) and files opened/saved via the user's file dialog (recent list) may be read or written

const MAX_SCRIPT = 10 * 1024 * 1024
const scriptsDir = () => path.join(app.getPath('userData'), 'Scripts')
const samePath = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

function recentScripts(): string[] {
  const v = store.readJson<unknown>('recent-scripts.json', [])
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
}

function addRecent(p: string) {
  store.writeJson('recent-scripts.json', [p, ...recentScripts().filter((x) => !samePath(x, p))].slice(0, 30))
}

function inScripts(p: string): boolean {
  const rel = path.relative(scriptsDir(), p)
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function checkScriptPath(v: unknown): string {
  const p = path.resolve(checkText(v, 1000))
  if (path.extname(p).toLowerCase() !== '.sql') throw new Error(t('SQL 파일(.sql)만 열 수 있어요'))
  if (!inScripts(p) && !recentScripts().some((x) => samePath(x, p))) throw new Error(t('허용되지 않은 파일이에요'))
  return p
}

function readScript(p: string): SqlFile {
  if (fs.statSync(p).size > MAX_SCRIPT) throw new Error(t('SQL 파일이 너무 커요 (10MB까지)'))
  const bytes = fs.readFileSync(p)
  return { path: p, name: path.basename(p), text: decodeText(bytes, detectEncoding(bytes)).replace(/^\uFEFF/, '') }
}

function listScriptFiles(): ScriptEntry[] {
  const out: ScriptEntry[] = []
  const walk = (dir: string, rel: string, depth: number) => {
    let entries: fs.Dirent[] = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (out.length >= 1000) return
      const p = path.join(dir, e.name)
      if (e.isDirectory() && depth < 4) walk(p, rel ? `${rel}/${e.name}` : e.name, depth + 1)
      else if (e.isFile() && e.name.toLowerCase().endsWith('.sql')) {
        const st = fs.statSync(p)
        out.push({ path: p, name: e.name, folder: rel, mtime: st.mtimeMs, size: st.size })
      }
    }
  }
  walk(scriptsDir(), '', 0)
  for (const p of recentScripts()) {
    if (inScripts(p)) continue
    try {
      const st = fs.statSync(p)
      out.push({ path: p, name: path.basename(p), folder: null, mtime: st.mtimeMs, size: st.size })
    } catch {
      // Deleted files are dropped from the list
    }
  }
  return out
}

/** Running data transfers and pending cancel requests (tabKey) */
const transfers = new Set<string>()
const transferCancels = new Set<string>()
/** Data diff results, per token (used for apply and SQL generation) */
const dataDiffs = new Map<string, { diff: DataDiff; connId: string }>()

type Handlers = { [K in keyof Api]: (...args: unknown[]) => ReturnType<Api[K]> }

const handlers: Handlers = {
  listConnections: async () => store.list(),
  saveConnection: async (c, s) => {
    const config = checkConfig(c)
    if (!config.name) throw new Error(t('이름을 적어 주세요'))
    if (config.id && !store.has(config.id)) throw new Error(t('접속 정보를 찾지 못했어요'))
    const info = store.save(config, checkSecrets(s))
    // Edited connection takes effect on the next connect, so disconnect now
    if (manager.isConnected(info.id)) await manager.disconnect(info.id)
    return info
  },
  deleteConnection: async (id) => {
    const cid = checkConnId(id)
    await manager.disconnect(cid)
    store.remove(cid)
  },
  duplicateConnection: async (id) => store.duplicate(checkConnId(id), t(' (복사본)')),
  moveConnection: async (id, to) => store.move(checkConnId(id), checkInt(to, 0, 100_000)),
  setConnectionFolder: async (ids, folder) => {
    if (!Array.isArray(ids) || ids.length > 10_000) throw new Error(t('잘못된 요청'))
    store.setFolder(ids.map(checkConnId), checkText(folder ?? '', 100).trim())
  },
  exportConnections: async () => {
    const file = await saveAs(t('접속 목록 내보내기'), 'dboard-connections.json', [{ name: 'JSON', extensions: ['json'] }])
    if (!file) return null
    // Passwords and SSH passwords are omitted (the importing side asks on connect)
    const list = store.list().map(({ saved: _saved, id: _id, ...c }) => c)
    fs.writeFileSync(file, JSON.stringify({ app: 'DBoard', version: 1, connections: list }, null, 2), 'utf8')
    return list.length
  },
  importConnections: async () => {
    const r = await dialog.showOpenDialog(win!, { title: t('접속 목록 가져오기'), properties: ['openFile'], filters: [{ name: 'JSON', extensions: ['json'] }, { name: t('모든 파일'), extensions: ['*'] }] })
    if (r.canceled || r.filePaths.length === 0) return null
    const f = r.filePaths[0]
    if (fs.statSync(f).size > 5 * 1024 * 1024) throw new Error(t('파일이 너무 커요'))
    let data: unknown
    try {
      data = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''))
    } catch {
      throw new Error(t('접속 목록 파일(JSON)이 아니에요'))
    }
    const raw = Array.isArray(data) ? data : (data as { connections?: unknown })?.connections
    if (!Array.isArray(raw) || raw.length > 1000) throw new Error(t('접속 목록 파일(JSON)이 아니에요'))
    const configs = raw.map((x) => checkConfig({ ...(typeof x === 'object' && x ? x : {}), id: '' })).filter((c) => c.name)
    for (const c of configs) store.save(c, {})
    return configs.length
  },
  testConnection: async (c, s) => {
    const config = checkConfig(c)
    validateForConnect(config)
    const saved = config.id && store.has(config.id) ? store.secrets(config.id) : {}
    // Testing uses the values entered now even if saving passwords is off
    const r = resolve({ ...config, savePassword: true }, config.savePassword ? saved : {}, checkSecrets(s), false) as Resolved
    r.config = config
    const tmp = new Manager(hostKeys)
    const t0 = performance.now()
    try {
      const live = await tmp.connect('test', r)
      return { version: live.version, ms: Math.round(performance.now() - t0) }
    } finally {
      await tmp.disconnectAll()
    }
  },
  connect: async (id, prompt) => {
    const cid = checkConnId(id)
    if (manager.isConnected(cid)) return { ok: true, version: manager.get(cid).version, newHostKey: null }
    const config = store.config(cid)
    validateForConnect(config)
    const r = resolve(config, store.secrets(cid), checkSecrets(prompt), true)
    if ('need' in r) return { ok: false, need: r.need }
    const live = await manager.connect(cid, r)
    const newHostKey = live.newHostKey
    live.newHostKey = null
    return { ok: true, version: live.version, newHostKey }
  },
  disconnect: async (id) => manager.disconnect(checkConnId(id)),
  connectedIds: async () => manager.connectedIds(),
  pickDbFile: async (driver, mode) => {
    const kind = checkOneOf(driver, ['sqlite', 'duckdb', 'files'] as const)
    const m = checkOneOf(mode, ['open', 'create', 'folder'] as const)
    if (kind === 'files') {
      const r = m === 'folder'
        ? await dialog.showOpenDialog(win!, { title: t('데이터 파일이 든 폴더 고르기'), properties: ['openDirectory'] })
        : await dialog.showOpenDialog(win!, { title: t('데이터 파일 고르기'), properties: ['openFile'], filters: [{ name: t('데이터 파일 (CSV·Parquet·JSON·엑셀)'), extensions: ['csv', 'tsv', 'txt', 'parquet', 'json', 'jsonl', 'ndjson', 'xlsx'] }, { name: t('모든 파일'), extensions: ['*'] }] })
      return r.canceled || r.filePaths.length === 0 ? null : r.filePaths[0]
    }
    const duck = kind === 'duckdb'
    const filters = [
      duck ? { name: t('DuckDB DB'), extensions: ['duckdb', 'ddb', 'db'] } : { name: t('SQLite DB'), extensions: ['db', 'sqlite', 'sqlite3', 'db3'] },
      { name: t('모든 파일'), extensions: ['*'] },
    ]
    if (m === 'open') {
      const r = await dialog.showOpenDialog(win!, { title: duck ? t('DuckDB 파일 열기') : t('SQLite 파일 열기'), properties: ['openFile'], filters })
      return r.canceled || r.filePaths.length === 0 ? null : r.filePaths[0]
    }
    const r = await dialog.showSaveDialog(win!, { title: duck ? t('새 DuckDB 파일 만들기') : t('새 SQLite 파일 만들기'), defaultPath: path.join(app.getPath('documents'), duck ? 'new.duckdb' : 'new.db'), filters })
    if (r.canceled || !r.filePath) return null
    // DuckDB creates the file on first connect (an empty file isn't a valid DuckDB file, so don't pre-create it)
    if (!duck && !fs.existsSync(r.filePath)) new DatabaseSync(r.filePath).close()
    return r.filePath
  },
  engineStatus: async () => engineStatus(),
  installEngine: async () => installDuckdb((url) => net.fetch(url)),
  pickKeyFile: async () => {
    const dir = path.join(os.homedir(), '.ssh')
    const r = await dialog.showOpenDialog(win!, { title: t('SSH 개인 키 고르기'), defaultPath: fs.existsSync(dir) ? dir : os.homedir(), properties: ['openFile', 'showHiddenFiles'] })
    return r.canceled || r.filePaths.length === 0 ? null : r.filePaths[0]
  },
  sshConfigHosts: async () => readSshConfigHosts(),
  pickCertFile: async (kind) => {
    const folder = checkOneOf(kind, ['file', 'folder'] as const) === 'folder'
    const r = await dialog.showOpenDialog(win!, {
      title: folder ? t('지갑 폴더 고르기 (ewallet.pem)') : t('인증서·키 파일 고르기'),
      properties: folder ? ['openDirectory'] : ['openFile', 'showHiddenFiles'],
      ...(folder ? {} : { filters: [{ name: t('인증서·키 (PEM)'), extensions: ['pem', 'crt', 'cer', 'key'] }, { name: t('모든 파일'), extensions: ['*'] }] }),
    })
    return r.canceled || r.filePaths.length === 0 ? null : r.filePaths[0]
  },
  forgetHostKey: async (host, port) => hostKeys.forget(`${checkText(host, 255)}:${checkInt(port, 1, 65535)}`),

  databases: async (id) => {
    const cid = checkConnId(id)
    const live = manager.get(cid)
    const r = await live.mod.databases(await live.metaSession(), metaOpts(cid))
    // Show the DB named in the connection even if it's a system DB (master etc.), using the driver's naming (Redis "7" → db7)
    const own = live.config.database ? live.defaultDb : ''
    if (own && !r.databases.includes(own)) r.databases.unshift(own)
    return r
  },
  schemas: async (id, db) => {
    const cid = checkConnId(id)
    const live = manager.get(cid)
    const d = checkName(db)
    return live.mod.schemas(await live.metaSession(d), d, metaOpts(cid))
  },
  objects: async (id, db, schema) => {
    const cid = checkConnId(id)
    const live = manager.get(cid)
    const d = checkName(db)
    return live.mod.objects(await live.metaSession(d), d, checkName(schema), metaOpts(cid))
  },
  columns: async (id, ref) => {
    const live = manager.get(checkConnId(id))
    const r = checkRef(ref)
    return live.mod.columns(await live.metaSession(r.db), r)
  },
  indexes: async (id, ref) => {
    const live = manager.get(checkConnId(id))
    const r = checkRef(ref)
    return live.mod.indexes(await live.metaSession(r.db), r)
  },
  ddl: async (id, ref, kind) => {
    const live = manager.get(checkConnId(id))
    const r = checkRef(ref)
    return live.mod.ddl(await live.metaSession(r.db), r, checkOneOf(kind, ['table', 'view'] as const))
  },
  completion: async (id, db, schema) => {
    const live = manager.get(checkConnId(id))
    const d = checkName(db)
    return live.mod.completion(await live.metaSession(d), d, checkName(schema))
  },

  compareSchemas: async (a, adb, asch, b, bdb, bsch) => {
    const ca = checkConnId(a)
    const cb = checkConnId(b)
    const la = manager.get(ca)
    const lb = manager.get(cb)
    if (la.mod.dialect !== lb.mod.dialect) throw new Error(t('같은 종류의 DB끼리만 비교할 수 있어요'))
    const da = checkName(adb) || la.defaultDb
    const dbb = checkName(bdb) || lb.defaultDb
    return compareSchemas(
      { mod: la.mod, s: await la.metaSession(da), db: da, schema: checkName(asch), o: metaOpts(ca) },
      { mod: lb.mod, s: await lb.metaSession(dbb), db: dbb, schema: checkName(bsch), o: metaOpts(cb) },
    )
  },
  transferData: async (a, adb, asch, b, bdb, bsch, tables, o, tabKey) => {
    const ca = checkConnId(a)
    const cb = checkConnId(b)
    checkWritable(cb, t('데이터를 옮길'))
    const la = manager.get(ca)
    const lb = manager.get(cb)
    if (!Array.isArray(tables) || tables.length === 0 || tables.length > 5000) throw new Error(t('옮길 표를 골라 주세요'))
    const list = tables.map(checkName)
    const ob = checkObject(o)
    const opts = { create: ob.create === true, truncate: ob.truncate === true, batch: checkInt(ob.batch ?? 500, 1, 5000), stopOnError: ob.stopOnError === true }
    const da = checkName(adb) || la.defaultDb
    const dbb = checkName(bdb) || lb.defaultDb
    const sa = checkName(asch)
    const sb = checkName(bsch)
    if (ca === cb && da === dbb && sa === sb) throw new Error(t('원본과 대상이 같아요'))
    const key = checkTabKey(tabKey)
    transfers.add(key)
    transferCancels.delete(key)
    try {
      const ss = await manager.editorSession(ca, key + '-src', da, sa)
      const ds = await manager.editorSession(cb, key, dbb, sb)
      return await transferData({ mod: la.mod, s: ss, db: da, schema: sa, o: metaOpts(ca) }, { mod: lb.mod, s: ds, db: dbb, schema: sb, o: metaOpts(cb) }, list, opts, () => transferCancels.has(key))
    } finally {
      transfers.delete(key)
      transferCancels.delete(key)
      await manager.closeEditor(key)
      await manager.closeEditor(key + '-src')
    }
  },
  compareData: async (a, aref, b, bref, o, tabKey) => {
    const ca = checkConnId(a)
    const cb = checkConnId(b)
    const ra = checkRef(aref)
    const rb = checkRef(bref)
    if (ca === cb && ra.db === rb.db && ra.schema === rb.schema && ra.table === rb.table) throw new Error(t('원본과 대상이 같아요'))
    const ob = checkObject(o)
    const names = (v: unknown) => {
      if (v === undefined) return []
      if (!Array.isArray(v) || v.length > 5000) throw new Error(t('잘못된 요청'))
      return v.map(checkName).filter(Boolean)
    }
    const la = manager.get(ca)
    const lb = manager.get(cb)
    const key = checkTabKey(tabKey)
    transfers.add(key)
    transferCancels.delete(key)
    try {
      const ss = await manager.editorSession(ca, key + '-src', ra.db || la.defaultDb, ra.schema)
      const ds = await manager.editorSession(cb, key, rb.db || lb.defaultDb, rb.schema)
      const { result, diff } = await compareData({ mod: la.mod, s: ss, ref: ra }, { mod: lb.mod, s: ds, ref: rb }, { key: names(ob.key), columns: names(ob.columns), sample: 100 }, () => transferCancels.has(key))
      const token = crypto.randomUUID()
      dataDiffs.set(token, { diff, connId: cb })
      // Drop old diff results (memory)
      while (dataDiffs.size > 4) dataDiffs.delete(dataDiffs.keys().next().value!)
      return { ...result, token }
    } finally {
      transfers.delete(key)
      transferCancels.delete(key)
      await manager.closeEditor(key)
      await manager.closeEditor(key + '-src')
    }
  },
  applyDataCompare: async (token, o, tabKey) => {
    const x = dataDiffs.get(checkText(token, 64))
    if (!x) throw new Error(t('비교 결과가 없어요. 다시 비교해 주세요.'))
    checkWritable(x.connId, t('데이터를 바꿀'))
    const key = checkTabKey(tabKey)
    const ob = checkObject(o)
    const opts = { insert: ob.insert === true, update: ob.update === true, delete: ob.delete === true }
    const live = manager.get(x.connId)
    transfers.add(key)
    transferCancels.delete(key)
    const t0 = performance.now()
    const base = { at: Date.now(), connId: x.connId, connName: live.config.name, db: x.diff.dst.ref.db || live.defaultDb, sql: t('-- 데이터 비교 적용: {table}', { table: x.diff.dst.ref.table }) }
    try {
      const s = await manager.editorSession(x.connId, key, x.diff.dst.ref.db || live.defaultDb, x.diff.dst.ref.schema)
      const r = await applyDiff(x.diff, s, opts, () => transferCancels.has(key))
      store.addHistory({ ...base, ms: Math.round(performance.now() - t0), rows: r.inserted + r.updated + r.deleted, error: null })
      dataDiffs.delete(checkText(token, 64))
      return r
    } catch (e) {
      store.addHistory({ ...base, ms: Math.round(performance.now() - t0), rows: null, error: errorMessage(e) })
      throw e
    } finally {
      transfers.delete(key)
      transferCancels.delete(key)
      await manager.closeEditor(key)
    }
  },
  dataCompareSql: async (token, o) => {
    const x = dataDiffs.get(checkText(token, 64))
    if (!x) throw new Error(t('비교 결과가 없어요. 다시 비교해 주세요.'))
    const ob = checkObject(o)
    const sql = diffSql(x.diff, { insert: ob.insert === true, update: ob.update === true, delete: ob.delete === true })
    if (sql.length > 4_000_000) throw new Error(t('SQL이 너무 커서 편집기로 열 수 없어요. 파일로 저장해 주세요.'))
    return sql
  },
  saveDataCompareSql: async (token, o) => {
    const x = dataDiffs.get(checkText(token, 64))
    if (!x) throw new Error(t('비교 결과가 없어요. 다시 비교해 주세요.'))
    const ob = checkObject(o)
    const sql = diffSql(x.diff, { insert: ob.insert === true, update: ob.update === true, delete: ob.delete === true })
    const file = await saveAs(t('SQL로 저장'), `${x.diff.dst.ref.table}_sync.sql`, [{ name: 'SQL', extensions: ['sql'] }])
    if (!file) return null
    fs.writeFileSync(file, sql)
    return file
  },
  dropDataCompare: async (token) => {
    dataDiffs.delete(checkText(token, 64))
  },
  searchNames: async (id, text, allDbs, db) => {
    const cid = checkConnId(id)
    const live = manager.get(cid)
    const q = checkText(text, 200).trim()
    if (!q) return []
    const dbs = checkBool(allDbs) ? (await live.mod.databases(await live.metaSession(), metaOpts(cid))).databases.slice(0, 100) : [checkName(db) || live.defaultDb]
    return search.searchNames(live.mod, (d) => live.metaSession(d), dbs, q, metaOpts(cid))
  },
  searchData: async (id, db, schema, text, tabKey) => {
    const cid = checkConnId(id)
    const live = manager.get(cid)
    const q = checkText(text, 200).trim()
    if (!q) return []
    const key = checkTabKey(tabKey)
    const d = checkName(db) || live.defaultDb
    const sc = checkName(schema)
    transfers.add(key)
    transferCancels.delete(key)
    try {
      const s = await manager.editorSession(cid, key, d, sc)
      return await search.searchData(live.mod, s, d, sc, q, metaOpts(cid), () => transferCancels.has(key))
    } finally {
      transfers.delete(key)
      transferCancels.delete(key)
      await manager.closeEditor(key)
    }
  },
  users: async (id) => {
    const live = manager.get(checkConnId(id))
    if (!live.mod.users) throw new Error(t('SQLite에는 사용자가 없어요'))
    return live.mod.users.list(await live.metaSession())
  },
  userGrants: async (id, name, host, db) => {
    const live = manager.get(checkConnId(id))
    if (!live.mod.users) throw new Error(t('SQLite에는 사용자가 없어요'))
    const d = checkName(db) || live.defaultDb
    return live.mod.users.grants(await live.metaSession(d), checkName(name), checkText(host ?? '', 255), d)
  },
  runUserAction: async (id, db, schema, action) => {
    const cid = checkConnId(id)
    checkWritable(cid, t('사용자를 바꿀'))
    const live = manager.get(cid)
    const a = checkUserAction(action)
    const list = userSql(live.mod.dialect, a, false)
    const shown = userSql(live.mod.dialect, a, true)
    const secret = 'password' in a ? a.password : ''
    const hide = (m: string) => (secret ? m.split(secret).join('********') : m)
    const d = checkName(db) || live.defaultDb
    const key = `usr-${Date.now()}-${Math.floor(Math.random() * 1e9)}`
    const base = { at: Date.now(), connId: cid, connName: live.config.name, db: d, sql: shown.join(';\n') + ';' }
    const t0 = performance.now()
    try {
      await dump.runStatements(await manager.editorSession(cid, key, d, checkName(schema)), live.mod.dialect, list)
      store.addHistory({ ...base, ms: Math.round(performance.now() - t0), rows: null, error: null })
    } catch (e) {
      // Keep passwords out of error text
      const msg = hide(errorMessage(e))
      store.addHistory({ ...base, ms: Math.round(performance.now() - t0), rows: null, error: msg })
      throw new Error(msg)
    } finally {
      await manager.closeEditor(key)
    }
  },
  serverStats: async (id) => {
    const live = manager.get(checkConnId(id))
    if (!live.mod.stats) throw new Error(t('SQLite에는 서버 상태가 없어요'))
    return { at: Date.now(), ...(await live.mod.stats(await live.metaSession())) }
  },
  erModel: async (id, db, schema) => {
    const cid = checkConnId(id)
    const live = manager.get(cid)
    const d = checkName(db)
    return erModel(live.mod, await live.metaSession(d), d, checkName(schema), metaOpts(cid))
  },
  saveDoc: async (name, ext, text) => {
    const e = checkOneOf(ext, ['html', 'md'] as const)
    const body = checkText(text, 64 * 1024 * 1024)
    const file = await saveAs(t('문서 저장'), `${checkText(name, 200).replace(/[\\/:*?"<>|]/g, '_')}.${e}`, e === 'html' ? [{ name: 'HTML', extensions: ['html', 'htm'] }] : [{ name: 'Markdown', extensions: ['md'] }])
    if (!file) return null
    fs.writeFileSync(file, body)
    return file
  },
  saveImage: async (name, kind, data) => {
    const k = checkOneOf(kind, ['png', 'svg'] as const)
    const body = checkText(data, 80_000_000)
    const file = await saveAs(t('그림 저장'), checkText(name, 200) + '.' + k, [{ name: k.toUpperCase(), extensions: [k] }])
    if (!file) return null
    fs.writeFileSync(file, k === 'png' ? Buffer.from(body, 'base64') : body)
    return file
  },
  serverSessions: async (id) => {
    const live = manager.get(checkConnId(id))
    if (!live.mod.sessions) throw new Error(t('SQLite에는 서버 세션이 없어요'))
    return live.mod.sessions.list(await live.metaSession())
  },
  lockWaits: async (id) => {
    const live = manager.get(checkConnId(id))
    if (!live.mod.locks) throw new Error(t('이 DB는 잠금 대기를 볼 수 없어요'))
    return live.mod.locks(await live.metaSession())
  },
  killSession: async (id, sid, queryOnly) => {
    const live = manager.get(checkConnId(id))
    if (!live.mod.sessions) throw new Error(t('SQLite에는 서버 세션이 없어요'))
    await live.mod.sessions.kill(await live.metaSession(), checkName(sid), checkBool(queryOnly))
  },
  extraObjects: async (id, db, schema) => {
    const live = manager.get(checkConnId(id))
    const d = checkName(db)
    return live.mod.extras(await live.metaSession(d), d, checkName(schema))
  },
  objectSource: async (id, db, schema, kind, oid) => {
    const live = manager.get(checkConnId(id))
    const d = checkName(db)
    return live.mod.source(await live.metaSession(d), d, checkName(schema), checkOneOf(kind, EXTRA_KINDS), checkName(oid))
  },
  routineInfo: async (id, db, schema, kind, oid) => {
    const live = manager.get(checkConnId(id))
    const d = checkName(db)
    if (!live.mod.routines) throw new Error(t('이 DB에는 실행할 프로시저·함수가 없어요'))
    return live.mod.routines(await live.metaSession(d), d, checkName(schema), checkOneOf(kind, ['procedure', 'function', 'package'] as const), checkName(oid))
  },
  tableDesign: async (id, ref) => {
    const live = manager.get(checkConnId(id))
    const r = checkRef(ref)
    return live.mod.design(await live.metaSession(r.db), r)
  },
  runDdl: async (id, db, schema, statements) => {
    const cid = checkConnId(id)
    checkWritable(cid, t('구조를 바꿀'))
    const live = manager.get(cid)
    if (!Array.isArray(statements) || statements.length === 0 || statements.length > 10_000) throw new Error(t('잘못된 요청'))
    const list = statements.map((x) => checkSql(x))
    const d = checkName(db)
    // Separate connection, so it doesn't mix with the editor tab's transaction
    const key = `ddl-${Date.now()}-${Math.floor(Math.random() * 1e9)}`
    const s = await manager.editorSession(cid, key, d, checkName(schema))
    const t0 = performance.now()
    const base = { at: Date.now(), connId: cid, connName: live.config.name, db: d || live.defaultDb, sql: asScript(live.mod.dialect, list) }
    try {
      await dump.runStatements(s, live.mod.dialect, list)
      store.addHistory({ ...base, ms: Math.round(performance.now() - t0), rows: null, error: null })
    } catch (e) {
      store.addHistory({ ...base, ms: Math.round(performance.now() - t0), rows: null, error: errorMessage(e) })
      throw e
    } finally {
      await manager.closeEditor(key)
    }
  },

  listTasks: async () => store.tasks(),
  saveTask: async (task) => {
    const saved = store.saveTask(checkTask(task))
    await syncBackground().catch((e) => {
      // A leftover entry is harmless: the app starts, finds nothing due and quits
      if (inBackground(saved)) throw e
    })
    return saved
  },
  deleteTask: async (id) => {
    store.deleteTask(checkId(id))
    await syncBackground().catch(() => undefined)
  },
  dashboards: async () => store.dashboards(),
  saveDashboard: async (d) => store.saveDashboard(checkDashboard(d)),
  deleteDashboard: async (id) => store.deleteDashboard(checkId(id)),
  exportDashboards: async (ids) => {
    if (ids !== null && (!Array.isArray(ids) || ids.length > MAX_DASHBOARDS)) throw new Error(t('잘못된 요청'))
    const list = store.dashboards().filter((x) => !ids || ids.includes(x.id))
    if (!list.length) throw new Error(t('지워진 대시보드예요'))
    const file = await saveAs(t('대시보드 내보내기'), `${list.length === 1 ? list[0].name : 'dboard-dashboards'}.json`, EXPORT_FILTERS.json)
    if (!file) return null
    fs.writeFileSync(file, JSON.stringify({ app: 'DBoard', ...DASH_FILE, ...toDashFile(list, store.list()) }, null, 2), 'utf8')
    return { path: file, n: list.length }
  },
  pickDashboards: async () => {
    const r = await dialog.showOpenDialog(win!, { title: t('대시보드 가져오기'), properties: ['openFile'], filters: [{ name: 'JSON', extensions: ['json'] }, { name: t('모든 파일'), extensions: ['*'] }] })
    if (r.canceled || r.filePaths.length === 0) return null
    if (fs.statSync(r.filePaths[0]).size > 20 * 1024 * 1024) throw new Error(t('파일이 너무 커요'))
    let data: unknown
    try {
      data = JSON.parse(fs.readFileSync(r.filePaths[0], 'utf8').replace(/^\uFEFF/, ''))
    } catch {
      throw new Error(t('DBoard 대시보드 파일이 아니에요'))
    }
    return checkDashFile(data)
  },
  importDashboards: async (list) => store.addDashboards(checkDashboards(list)),
  dashQuery: async (tabKey, slot, id, db, schema, sql) => dash.query(checkTabKey(tabKey), checkInt(slot, 0, 7), checkConnId(id), checkName(db), checkName(schema), checkSql(sql)),
  taskBackground: async () => (master.enabled() ? t('마스터 비밀번호를 켜 두면 저장된 비밀번호를 읽을 수 없어서 DBoard가 켜져 있을 때만 실행해요') : backgroundError),
  pickTaskFile: async (name, ext) => {
    const e = checkOneOf(ext, ['csv', 'xlsx', 'json', 'md', 'html', 'xml', 'txt', 'sql'] as const)
    return saveAs(t('작업이 쓸 파일'), `${checkText(name, 200)}.${e}`, EXPORT_FILTERS[e] ?? SQL_FILTER)
  },
  runTask: async (id, tabKey) => {
    const task = store.tasks().find((x) => x.id === checkId(id))
    if (!task) throw new Error(t('작업을 찾지 못했어요'))
    const run = await executeTask(task, checkTabKey(tabKey))
    // Schedule/name may have changed while running, so attach only the result to what is saved now
    const fresh = store.tasks().find((x) => x.id === task.id)
    if (fresh) store.saveTask({ ...fresh, lastRun: run })
    return run
  },
  fakeData: async (id, ref, spec, preview, tabKey) => {
    const cid = checkConnId(id)
    const r = checkRef(ref)
    const sp = checkFakeSpec(spec)
    const live = manager.get(cid)
    const key = checkTabKey(tabKey)
    if (!preview) checkWritable(cid, t('데이터를 넣을'))
    transfers.add(key)
    transferCancels.delete(key)
    const t0 = performance.now()
    try {
      const s = await manager.editorSession(cid, key, r.db || live.defaultDb, r.schema)
      if (preview === true) return { ...(await previewFake(live.mod, s, r, sp)), inserted: 0 }
      const n = await insertFake(live.mod, s, r, sp, () => transferCancels.has(key))
      store.addHistory({ at: Date.now(), connId: cid, connName: live.config.name, db: r.db || live.defaultDb, sql: t('-- 시험 데이터 {n}행: {table}', { n, table: r.table }), ms: Math.round(performance.now() - t0), rows: n, error: null })
      return { columns: [], rows: [], inserted: n }
    } finally {
      transfers.delete(key)
      transferCancels.delete(key)
      await manager.closeEditor(key)
    }
  },
  runMaintenance: async (id, tabKey, ref, ops) => {
    const cid = checkConnId(id)
    const key = checkTabKey(tabKey)
    const r = checkRef(ref)
    const live = manager.get(cid)
    const d = live.mod.dialect
    const all = maintenanceOps(d)
    if (!Array.isArray(ops) || ops.length === 0 || ops.length > all.length) throw new Error(t('잘못된 요청'))
    const picked = ops.map((x) => {
      const op = all.find((o) => o.id === x)
      if (!op) throw new Error(t('잘못된 요청'))
      return op
    })
    if (picked.some((o) => o.changes)) checkWritable(cid, t('유지 보수를 실행할'))
    // Separate connection (doesn't mix with the editor tab's transaction; PostgreSQL VACUUM only works outside a transaction)
    const s = await manager.editorSession(cid, key, r.db, r.schema)
    const out: MaintResult[] = []
    try {
      for (const op of picked) {
        const sql = maintenanceSql(d, r, op.id)
        const t0 = performance.now()
        const results: StatementResult[] = []
        let error: string | null = null
        try {
          for (const x of sql) results.push(...(await s.run(x, 1000)))
        } catch (e) {
          error = errorMessage(e)
        }
        const ms = Math.round(performance.now() - t0)
        out.push({ op: op.id, sql, ms, results, error })
        store.addHistory({ at: Date.now(), connId: cid, connName: live.config.name, db: r.db || live.defaultDb, sql: sql.join(';\n') + ';', ms, rows: null, error })
        if (error) break
      }
    } finally {
      await manager.closeEditor(key)
    }
    return out
  },

  runSql: async (id, tabKey, db, schema, sql, maxRows, manual) => {
    const cid = checkConnId(id)
    const live = manager.get(cid)
    const text = checkSql(sql)
    const d = checkName(db)
    // Read-only: statements that change data aren't run (SQL Server has no server-side setting, so it's blocked only here)
    if (live.config.readOnly === true && !isReadOnlyQuery(text, live.mod.dialect)) throw new Error(t('읽기 전용 접속이라 데이터나 구조를 바꾸는 문장은 실행할 수 없어요'))
    const s = await manager.editorSession(cid, checkTabKey(tabKey), d, checkName(schema))
    await s.setManualCommit(checkBool(manual ?? false) && features(live.mod.dialect).transactions)
    const t0 = performance.now()
    const base = { at: Date.now(), connId: cid, connName: live.config.name, db: d || live.defaultDb, sql: text }
    try {
      const res = await s.runManaged(text, checkInt(maxRows, 1, 1_000_000))
      const rows = res.reduce<number | null>((n, r) => (r.columns ? (n ?? 0) + r.rows.length : r.affected !== null ? (n ?? 0) + r.affected : n), null)
      store.addHistory({ ...base, ms: Math.round(performance.now() - t0), rows, error: null })
      return res
    } catch (e) {
      store.addHistory({ ...base, ms: Math.round(performance.now() - t0), rows: null, error: errorMessage(e) })
      throw e
    }
  },
  resultSource: async (id, tabKey, place, sql, columns) => {
    const cid = checkConnId(id)
    if (!Array.isArray(columns) || columns.length > 100_000) throw new Error(t('잘못된 요청'))
    const s = await sameEditor(cid, checkTabKey(tabKey), checkInt(place, 0))
    return await resultSource(manager.get(cid), s, checkSql(sql), columns.map((c) => checkText(c, 1000)))
  },
  applyResultEdits: async (id, tabKey, place, ref, changes, manual, sql, maxRows) => {
    const cid = checkConnId(id)
    checkWritable(cid, t('데이터를 고칠'))
    const live = manager.get(cid)
    if (!features(live.mod.dialect).editRows) throw new Error(t('이 DB는 표 화면에서 행을 고칠 수 없어요. SQL 편집기에서 고쳐 주세요.'))
    const s = await sameEditor(cid, checkTabKey(tabKey), checkInt(place, 0), checkBool(manual) && features(live.mod.dialect).transactions)
    const list = checkResultChanges(changes)
    const [text, limit] = [checkSql(sql), checkInt(maxRows, 1, 1_000_000)]
    const done = await applyResultEdits(live, s, checkRef(ref), list)
    return { ...done, result: list.inserts.length ? await rerunResult(live, s, text, limit) : null }
  },
  cancelSql: async (tabKey) => {
    const k = checkTabKey(tabKey)
    if (transfers.has(k)) transferCancels.add(k)
    await manager.cancel(k)
    await manager.cancel(k + '-src')
    await dash.cancel(k)
  },
  commitTx: async (tabKey) => {
    await (await manager.existingEditor(checkTabKey(tabKey)))?.endTransaction(true)
  },
  rollbackTx: async (tabKey) => {
    await (await manager.existingEditor(checkTabKey(tabKey)))?.endTransaction(false)
  },
  checkSql: async (id, tabKey, db, schema, sql) => {
    const cid = checkConnId(id)
    manager.get(cid)
    const text = checkSql(sql)
    const key = checkTabKey(tabKey).slice(0, 50) + '-check'
    // Separate connection: doesn't mix with the editor's transaction/settings
    const s = await manager.editorSession(cid, key, checkName(db), checkName(schema))
    try {
      return await checkStatements(s, text)
    } finally {
      await manager.closeEditor(key)
    }
  },
  explain: async (id, tabKey, db, schema, sql, manual, analyze) => {
    const cid = checkConnId(id)
    const live = manager.get(cid)
    const text = checkSql(sql)
    if (analyze === true && live.config.readOnly === true && !isReadOnlyQuery(text, live.mod.dialect)) throw new Error(t('읽기 전용 접속이라 데이터나 구조를 바꾸는 문장은 실행할 수 없어요'))
    const s = await manager.editorSession(cid, checkTabKey(tabKey), checkName(db), checkName(schema))
    await s.setManualCommit(checkBool(manual ?? false) && features(live.mod.dialect).transactions)
    return analyze === true ? explainActual(s, text) : explain(s, text)
  },
  partitions: async (id, ref) => {
    const live = manager.get(checkConnId(id))
    const r = checkRef(ref)
    return live.mod.partitions ? live.mod.partitions(await live.metaSession(r.db), r) : { method: '', parts: [] }
  },
  tablespaces: async (id) => {
    const live = manager.get(checkConnId(id))
    return live.mod.tablespaces ? live.mod.tablespaces(await live.metaSession()) : []
  },
  foreignKeys: async (id, ref) => {
    const live = manager.get(checkConnId(id))
    const r = checkRef(ref)
    return live.mod.foreignKeys(await live.metaSession(r.db), r)
  },
  schemaForeignKeys: async (id, db, schema) => {
    const live = manager.get(checkConnId(id))
    const d = checkName(db)
    if (!live.mod.schemaForeignKeys || !features(live.mod.dialect).foreignKeys) return []
    return live.mod.schemaForeignKeys(await live.metaSession(d), d, checkName(schema))
  },
  cellValue: async (id, ref, keyValues, column) => {
    const live = manager.get(checkConnId(id))
    if (!Array.isArray(keyValues) || keyValues.length > 1000) throw new Error(t('잘못된 요청'))
    return ops.cellValue(live, checkRef(ref), keyValues.map(checkCell), checkName(column), VALUE_LIMIT)
  },
  saveCellValue: async (id, ref, keyValues, column, name) => {
    const live = manager.get(checkConnId(id))
    if (!Array.isArray(keyValues) || keyValues.length > 1000) throw new Error(t('잘못된 요청'))
    const v = await ops.cellValue(live, checkRef(ref), keyValues.map(checkCell), checkName(column), 1024 * 1024 * 1024)
    const bin = v !== null && typeof v === 'object'
    const file = await saveAs(t('값을 파일로 저장'), checkText(name, 200) + (bin ? '.bin' : '.txt'), [{ name: t('모든 파일'), extensions: ['*'] }])
    if (!file) return null
    fs.writeFileSync(file, bin ? Buffer.from(v.bin, 'hex') : v === null ? '' : String(v))
    return file
  },
  closeSession: async (tabKey) => {
    const k = checkTabKey(tabKey)
    await Promise.all([manager.closeEditor(k), dash.close(k)])
  },
  history: async (search, limit) => store.history(checkText(search ?? '', 1000), checkInt(limit, 1, 1000)),
  clearHistory: async () => store.clearHistory(),

  tableData: async (id, ref, q) => ops.tableData(manager.get(checkConnId(id)), checkRef(ref), checkDataQuery(q)),
  countRows: async (id, ref, filter) => ops.countRows(manager.get(checkConnId(id)), checkRef(ref), checkText(filter ?? '', 100_000)),
  applyChanges: async (id, ref, changes) => {
    const cid = checkConnId(id)
    checkWritable(cid, t('데이터를 고칠'))
    const live = manager.get(cid)
    if (!features(live.mod.dialect).editRows) throw new Error(t('이 DB는 표 화면에서 행을 고칠 수 없어요. SQL 편집기에서 고쳐 주세요.'))
    return ops.applyChanges(live, checkRef(ref), checkChanges(changes))
  },
  nosqlChange: async (id, ref, changes, dry) => {
    const { nosql, s, r } = await nosqlTarget(id, ref, true)
    return nosql.change(s, r, checkNosqlChanges(changes), checkBool(dry))
  },
  nosqlAction: async (id, ref, action, dry) => {
    const { nosql, s, r, live } = await nosqlTarget(id, ref, true)
    const a = checkNosqlAction(action)
    const t0 = performance.now()
    const commands = await nosql.action(s, r, a, checkBool(dry))
    if (!dry) store.addHistory({ at: Date.now(), connId: live.config.id, connName: live.config.name, db: r.db || live.defaultDb, sql: commands.join('\n'), ms: Math.round(performance.now() - t0), rows: null, error: null })
    return commands
  },
  nosqlDoc: async (id, ref, rowId) => {
    const { doc, s, r } = await nosqlTarget(id, ref)
    return doc().read(s, r, checkRowId(rowId))
  },
  nosqlValue: async (id, ref, rowId, field) => {
    const { doc, s, r } = await nosqlTarget(id, ref)
    return doc().value(s, r, checkRowId(rowId), checkName(field))
  },
  nosqlSaveDoc: async (id, ref, rowId, text, before) => {
    const { doc, s, r } = await nosqlTarget(id, ref, true)
    return doc().save(s, r, rowId === null ? null : checkRowId(rowId), checkText(text, 50_000_000), checkText(before, 50_000_000))
  },

  saveCsv: async (name, columns, rows, o) => {
    if (!Array.isArray(columns) || !Array.isArray(rows) || rows.length > 2_000_000) throw new Error(t('잘못된 요청'))
    const cols = columns.map((c) => checkText(c, 1000))
    const opts = checkCsvWrite(o)
    const data = rows.map((r) => {
      if (!Array.isArray(r)) throw new Error(t('잘못된 요청'))
      return r.map(checkCell)
    })
    const file = await saveExport(t('내보내기'), checkText(name, 200), opts)
    if (!file) return null
    return { path: file, rows: await ops.saveRowsCsv(file, cols, data, opts) }
  },
  exportQueryCsv: async (id, tabKey, db, schema, sql, o, name) => {
    const cid = checkConnId(id)
    const text = checkSql(sql)
    const live = manager.get(cid)
    // Re-runs the query to fetch everything, so only read-only statements
    if (!isReadOnlyQuery(text, dialectOf(live.config.driver))) throw new Error(t('SELECT처럼 읽기만 하는 문장만 다시 실행해서 내보낼 수 있어요'))
    const opts = checkCsvWrite(o)
    const file = await saveExport(t('내보내기'), checkText(name, 200), opts)
    if (!file) return null
    const s = await manager.editorSession(cid, checkTabKey(tabKey), checkName(db), checkName(schema))
    return { path: file, rows: await ops.exportSql(s, text, file, opts) }
  },
  exportTableCsv: async (id, ref, filter, order, o) => {
    const live = manager.get(checkConnId(id))
    const r = checkRef(ref)
    const opts = checkCsvWrite(o)
    const file = await saveExport(t('내보내기'), r.table, opts)
    if (!file) return null
    return { path: file, rows: await ops.exportTable(live, r, checkText(filter ?? '', 100_000), checkSort(order ?? []), file, { ...opts, table: opts.table || r.table }) }
  },
  // SQL dump / SQL file run: separate connection so explorer and editor aren't blocked; cancel via tabKey
  exportDump: async (id, tabKey, db, schema, objects, o, name) => {
    const cid = checkConnId(id)
    const live = manager.get(cid)
    const key = checkTabKey(tabKey)
    const list = checkDumpObjects(objects)
    const opts = checkDumpOptions(o)
    if (list.length === 0) throw new Error(t('내보낼 표를 골라 주세요'))
    const d = checkName(db)
    const sc = checkName(schema)
    const file = await saveAs(t('SQL 덤프 저장'), checkText(name, 200) + '.sql', SQL_FILTER)
    if (!file) return null
    const s = await manager.editorSession(cid, key, d, sc)
    try {
      const r = await dump.writeDump(s, live.mod, d || live.defaultDb, sc, list, file, opts, { conn: live.config.name, version: live.version })
      return { path: file, ...r }
    } finally {
      await manager.closeEditor(key)
    }
  },
  pickSqlFile: async () => {
    const r = await dialog.showOpenDialog(win!, { title: t('SQL 파일 고르기'), properties: ['openFile'], filters: [...SQL_FILTER, { name: t('모든 파일'), extensions: ['*'] }] })
    if (r.canceled || r.filePaths.length === 0) return null
    allowFile(r.filePaths[0])
    return r.filePaths[0]
  },
  runSqlFile: async (id, tabKey, db, schema, file) => {
    const cid = checkConnId(id)
    checkWritable(cid, t('SQL 파일을 실행할'))
    const live = manager.get(cid)
    const key = checkTabKey(tabKey)
    const f = checkPickedFile(file)
    const d = checkName(db)
    const s = await manager.editorSession(cid, key, d, checkName(schema))
    const t0 = performance.now()
    const base = { at: Date.now(), connId: cid, connName: live.config.name, db: d || live.defaultDb, sql: `-- ${t('SQL 파일 실행')}: ${path.basename(f)}` }
    try {
      const r = await dump.runSqlFile(s, live.mod.dialect, f)
      store.addHistory({ ...base, ms: Math.round(performance.now() - t0), rows: null, error: null })
      return r
    } catch (e) {
      store.addHistory({ ...base, ms: Math.round(performance.now() - t0), rows: null, error: errorMessage(e) })
      throw e
    } finally {
      await manager.closeEditor(key)
    }
  },
  openSqlFile: async () => {
    fs.mkdirSync(scriptsDir(), { recursive: true })
    const r = await dialog.showOpenDialog(win!, { title: t('SQL 파일 열기'), defaultPath: scriptsDir(), properties: ['openFile'], filters: [...SQL_FILTER, { name: t('모든 파일'), extensions: ['*'] }] })
    if (r.canceled || r.filePaths.length === 0) return null
    const f = readScript(r.filePaths[0])
    addRecent(f.path)
    return f
  },
  readSqlFile: async (p) => readScript(checkScriptPath(p)),
  saveSqlFile: async (p, text, name) => {
    const body = checkText(text, MAX_SCRIPT)
    let file: string
    if (p === null || p === undefined || p === '') {
      fs.mkdirSync(scriptsDir(), { recursive: true })
      const base = checkText(name ?? '', 200).replace(/[\\/:*?"<>|]/g, '_').replace(/\.sql$/i, '').trim() || 'script'
      const r = await dialog.showSaveDialog(win!, { title: t('SQL 파일로 저장'), defaultPath: path.join(scriptsDir(), base + '.sql'), filters: SQL_FILTER })
      if (r.canceled || !r.filePath) return null
      file = r.filePath.toLowerCase().endsWith('.sql') ? r.filePath : r.filePath + '.sql'
    } else file = checkScriptPath(p)
    fs.writeFileSync(file, body, 'utf8')
    addRecent(file)
    return { path: file, name: path.basename(file), text: '' }
  },
  listScripts: async () => ({ dir: scriptsDir(), files: listScriptFiles() }),
  forgetScript: async (p) => {
    const f = path.resolve(checkText(p, 1000))
    store.writeJson('recent-scripts.json', recentScripts().filter((x) => !samePath(x, f)))
  },
  revealScript: async (p) => {
    if (p === null || p === undefined) {
      fs.mkdirSync(scriptsDir(), { recursive: true })
      await shell.openPath(scriptsDir())
      return
    }
    shell.showItemInFolder(checkScriptPath(p))
  },
  pickCsv: async () => {
    const r = await dialog.showOpenDialog(win!, { title: t('CSV 파일 고르기'), properties: ['openFile'], filters: [...CSV_FILTER, { name: t('모든 파일'), extensions: ['*'] }] })
    if (r.canceled || r.filePaths.length === 0) return null
    allowFile(r.filePaths[0])
    return r.filePaths[0]
  },
  previewCsv: async (file, o) => {
    const f = checkPickedFile(file)
    return ops.previewCsv(f, checkCsvRead(o), path.basename(f))
  },
  importCsv: async (id, ref, file, o) => {
    const cid = checkConnId(id)
    checkWritable(cid, t('가져올'))
    return ops.importCsv(manager.get(cid), checkRef(ref), checkPickedFile(file), checkImport(o))
  },

  nosqlFile: async (id, ref, file, o) => {
    const live = manager.get(checkConnId(id))
    if (!live.mod.nosql) throw new Error(t('이 DB에서는 쓸 수 없는 기능이에요'))
    return previewNosql(live, checkPlace(ref), checkPickedFile(file), checkCsvRead(o))
  },
  nosqlImport: async (id, ref, file, o) => {
    const cid = checkConnId(id)
    checkWritable(cid, t('가져올'))
    const live = manager.get(cid)
    if (!live.mod.nosql) throw new Error(t('이 DB에서는 쓸 수 없는 기능이에요'))
    return importNosql(live, live.mod.dialect === 'mongodb' ? checkRef(ref) : checkPlace(ref), checkPickedFile(file), checkNosqlImport(o))
  },
  exportKeys: async (id, db, pattern) => {
    const live = manager.get(checkConnId(id))
    const d = checkName(db)
    const match = checkText(pattern, 1000)
    const write = live.mod.nosql?.exportKeys
    if (!write) throw new Error(t('이 DB에서는 쓸 수 없는 기능이에요'))
    const file = await saveAs(t('키 내보내기'), `${live.config.name}-${d}.json`, EXPORT_FILTERS.json)
    if (!file) return null
    const s = await live.metaSession(d)
    return { path: file, ...(await replaceFile(file, (tmp) => write(s, match, tmp))) }
  },

  settings: async () => readSettings(),
  saveSettings: async (s) => {
    const next = normalizeSettings(s)
    store.writeJson('settings.json', next)
    applyTheme(next)
    setLang(resolveLang(next.language, app.getLocale()))
    zoomSetting = next.zoom
    applyZoom()
    updater.settingsChanged()
    return next
  },
  lockState: async () => ({ enabled: master.enabled(), locked: master.locked() }),
  unlock: async (pw) => master.unlock(checkText(pw, 1024)),
  lockNow: async () => master.lock(),
  // Changing the master password makes remembered Entra ID logins undecryptable, so clear them (sign in again on next connect)
  setMasterPassword: async (pw, old) => {
    await master.setPassword(store, checkText(pw, 1024), checkText(old ?? '', 1024))
    forgetEntraLogins()
    await syncBackground().catch(() => undefined)
  },
  disableMaster: async (pw) => {
    await master.disable(store, checkText(pw, 1024))
    forgetEntraLogins()
    await syncBackground().catch(() => undefined)
  },
  resetMaster: async () => {
    await master.reset(store)
    forgetEntraLogins()
    await syncBackground().catch(() => undefined)
  },
  forgetEntraLogins: async () => forgetEntraLogins(),
  appInfo: async () => ({ version: app.getVersion(), secureStorage: safeStorage.isEncryptionAvailable() }),
  copyText: async (text) => clipboard.writeText(checkText(text, 200_000_000)),
  updateStatus: async () => updater.getStatus(),
  checkForUpdates: async () => updater.check(),
  installUpdate: async () => updater.install(),
  openUrl: async (url) => {
    if (typeof url !== 'string' || !/^https?:\/\/[^\s]+$/i.test(url) || url.length > 4000) throw new Error(t('열 수 없는 주소'))
    await shell.openExternal(url)
  },
}

/** Verify the request comes from our own renderer (so another page opened by mistake can't use these features) */
function fromApp(e: IpcMainInvokeEvent): boolean {
  const url = e.senderFrame?.url ?? ''
  return DEV_URL ? url.startsWith(DEV_URL) : url.startsWith('file://')
}

/** Calls refused while the master password is locked */
const LOCKED_BLOCK = new Set<string>(['connect', 'testConnection', 'saveConnection', 'duplicateConnection', 'runTask', 'importConnections'])

/** Channel name = method name. Errors reach the renderer as message only ({ok:false, error}) */
function registerIpc() {
  for (const name of API_METHODS) {
    const fn = handlers[name] as (...args: unknown[]) => Promise<unknown>
    ipcMain.handle(name, async (e, ...args) => {
      if (!fromApp(e)) return { ok: false, error: t('허용되지 않은 요청') }
      // While locked by the master password, block anything that uses saved secrets (connect/save)
      if (master.locked() && LOCKED_BLOCK.has(name)) return { ok: false, error: t('마스터 비밀번호로 잠겨 있어요. 먼저 풀어 주세요.') }
      try {
        return { ok: true, data: await fn(...args) }
      } catch (err) {
        return { ok: false, error: errorMessage(err) }
      }
    })
  }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 640,
    title: 'DBoard',
    ...(!app.isPackaged && fs.existsSync(path.join(app.getAppPath(), 'build', 'icon.png')) ? { icon: path.join(app.getAppPath(), 'build', 'icon.png') } : {}),
    show: false,
    titleBarStyle: 'hidden',
    titleBarOverlay: titleBarOverlay(1),
    backgroundColor: titleBarOverlay(1).color,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: !E2E,
    },
  })
  win.once('ready-to-show', () => win?.show())
  const themeChanged = () => {
    applyTitleBar()
    win?.setBackgroundColor(titleBarOverlay(1).color)
  }
  nativeTheme.on('updated', themeChanged)
  win.on('closed', () => nativeTheme.off('updated', themeChanged))

  let timer: NodeJS.Timeout | undefined
  win.on('resize', () => {
    clearTimeout(timer)
    timer = setTimeout(applyZoom, 60)
  })
  win.webContents.on('did-finish-load', applyZoom)
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown' || !(input.control || input.meta) || input.alt) return
    if (input.key === '=' || input.key === '+') zoomStep(1)
    else if (input.key === '-' || input.key === '_') zoomStep(-1)
    else if (input.key === '0') setZoom(0)
    else return
    e.preventDefault()
  })

  // Block navigation away from the app; external http/https links open in the default browser
  win.webContents.on('will-navigate', (e, url) => {
    if (DEV_URL ? !url.startsWith(DEV_URL) : !url.startsWith('file://')) e.preventDefault()
  })
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })

  if (DEV_URL) void win.loadURL(DEV_URL)
  else void win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'))
}

/** Runs a saved task (the connection it uses must already be connected); failures are returned as results too */
async function executeTask(task: SavedTask, key: string): Promise<TaskRun> {
  // {date} in the file name → run date and time
  const now = new Date()
  const p2 = (n: number) => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}${p2(now.getMonth() + 1)}${p2(now.getDate())}-${p2(now.getHours())}${p2(now.getMinutes())}${p2(now.getSeconds())}`
  const fileOf = (f: string) => f.replace(/\{date\}/g, stamp)
  const t0 = performance.now()
  let run: TaskRun
  transfers.add(key)
  transferCancels.delete(key)
  const cancelled = () => transferCancels.has(key)
  try {
    let message = ''
    let ok = true
    if (task.export) {
      const e = task.export
      const live = manager.get(e.connId)
      const file = fileOf(e.file)
      const rows = await replaceFile(file, (tmp) => ops.exportTable(live, e.ref, e.filter, e.order, tmp, { ...e.options, table: e.options.table || e.ref.table }))
      message = t('{n}행을 썼어요: {file}', { n: rows, file })
    } else if (task.dump) {
      const e = task.dump
      const live = manager.get(e.connId)
      const file = fileOf(e.file)
      const s = await manager.editorSession(e.connId, key, e.db, e.schema)
      const r = await replaceFile(file, (tmp) => dump.writeDump(s, live.mod, e.db || live.defaultDb, e.schema, e.objects, tmp, e.options, { conn: live.config.name, version: live.version }))
      message = t('덤프를 저장했어요 (표 {t}개 · 뷰 {v}개 · {n}행): {path}', { t: r.tables, v: r.views, n: r.rows, path: file })
    } else if (task.transfer) {
      const e = task.transfer
      checkWritable(e.dstConn, t('데이터를 옮길'))
      const la = manager.get(e.srcConn)
      const lb = manager.get(e.dstConn)
      const ss = await manager.editorSession(e.srcConn, key + '-src', e.srcDb || la.defaultDb, e.srcSchema)
      const ds = await manager.editorSession(e.dstConn, key, e.dstDb || lb.defaultDb, e.dstSchema)
      const r = await transferData({ mod: la.mod, s: ss, db: e.srcDb || la.defaultDb, schema: e.srcSchema, o: metaOpts(e.srcConn) }, { mod: lb.mod, s: ds, db: e.dstDb || lb.defaultDb, schema: e.dstSchema, o: metaOpts(e.dstConn) }, e.tables, e.options, cancelled)
      const failed = r.tables.filter((x) => x.error)
      ok = failed.length === 0
      message = t('표 {n}개 · {rows}행을 옮겼어요', { n: r.tables.length - failed.length, rows: r.tables.reduce((s, x) => s + (x.rows ?? 0), 0) }) + (failed.length ? ' · ' + t('실패 {n}개: {names}', { n: failed.length, names: failed.map((x) => x.name).join(', ') }) : '')
    } else if (task.sql) {
      const e = task.sql
      const live = manager.get(e.connId)
      const d = live.mod.dialect
      if (live.config.readOnly === true && splitSql(e.sql, d).some((x) => !isReadOnlyQuery(x.text, d))) throw new Error(t('읽기 전용 접속이라 데이터나 구조를 바꾸는 문장은 실행할 수 없어요'))
      const s = await manager.editorSession(e.connId, key, e.db, e.schema)
      const file = e.result ? fileOf(e.result.file) : ''
      const r = await runSqlTask(s, { sql: e.sql, atomic: e.atomic, options: e.result?.options ?? null }, file, cancelled)
      const parts = r.rows === null ? [t('문장 {n}개를 실행했어요', { n: r.statements })] : [t('{n}행을 썼어요: {file}', { n: r.rows, file })]
      if (r.changed) parts.push(t('{n}행 바뀜', { n: r.changed }))
      message = parts.join(' · ')
    } else if (task.keys) {
      const e = task.keys
      const write = manager.get(e.connId).mod.nosql?.exportKeys
      if (!write) throw new Error(t('이 DB에서는 쓸 수 없는 기능이에요'))
      const file = fileOf(e.file)
      const s = await manager.editorSession(e.connId, key, e.db, '')
      const r = await replaceFile(file, (tmp) => write(s, e.pattern, tmp, cancelled))
      message = t('키 {n}개를 썼어요: {file}', { n: r.rows, file }) + (r.skipped ? ' · ' + t('글로 옮길 수 없는 종류 {n}개는 뺐어요', { n: r.skipped }) : '')
    } else if (task.compare) {
      const e = task.compare
      const la = manager.get(e.srcConn)
      const lb = manager.get(e.dstConn)
      const ss = await manager.editorSession(e.srcConn, key + '-src', e.src.db || la.defaultDb, e.src.schema)
      const ds = await manager.editorSession(e.dstConn, key, e.dst.db || lb.defaultDb, e.dst.schema)
      const { result, diff } = await compareData({ mod: la.mod, s: ss, ref: e.src }, { mod: lb.mod, s: ds, ref: e.dst }, { key: e.key, columns: [], sample: 0 }, cancelled)
      const want = (e.apply.insert ? result.inserts : 0) + (e.apply.update ? result.updates : 0) + (e.apply.delete ? result.deletes : 0)
      if (want > 0) {
        checkWritable(e.dstConn, t('데이터를 바꿀'))
        const a = await applyDiff(diff, ds, e.apply, cancelled)
        message = t('적용했어요: 넣기 {i} · 고치기 {u} · 지우기 {d}', { i: a.inserted, u: a.updated, d: a.deleted })
      } else message = t('같음 {s} · 원본에만 {i} · 다름 {u} · 대상에만 {d} — 적용할 것이 없어요', { s: result.same, i: result.inserts, u: result.updates, d: result.deletes })
    }
    run = { at: Date.now(), ok, message, ms: Math.round(performance.now() - t0) }
  } catch (e) {
    run = { at: Date.now(), ok: false, message: errorMessage(e), ms: Math.round(performance.now() - t0) }
  } finally {
    transfers.delete(key)
    transferCancels.delete(key)
    await manager.closeEditor(key)
    await manager.closeEditor(key + '-src')
  }
  return run
}

// Task scheduling: every 30s while the app is open, once when Windows started it in the background

const appStarted = Date.now()
const scheduledRunning = new Set<string>()

/** Runs scheduled tasks that are due: if not connected, connect with the saved password and disconnect afterwards. `done` = started by Windows: tasks already run by this process, not run twice */
async function schedulerTick(done?: Set<string>): Promise<number> {
  const now = Date.now()
  let ran = 0
  for (const task of store.tasks()) {
    const sch = task.schedule
    if (!sch || sch.kind === 'off' || scheduledRunning.has(task.id) || master.locked()) continue
    if (done) {
      if (done.has(task.id) || !dueInBackground(sch, task.lastRun, task.savedAt ?? 0, now)) continue
      done.add(task.id)
    } else {
      // Without catch-up, missed runs are not made up: counting starts from app launch
      const base = Math.max(task.lastRun?.at ?? 0, task.savedAt ?? 0, sch.catchUp ? 0 : appStarted)
      // e2e counts "every N minutes" in seconds (for quick checks)
      const next = nextRun(sch, new Date(base), E2E && process.env.DBOARD_E2E_FAST_SCHEDULE === '1' ? 1000 : 60_000)
      if (!next || next.getTime() > now) continue
    }
    scheduledRunning.add(task.id)
    ran++
    const opened: string[] = []
    let run: TaskRun
    try {
      for (const id of taskConns(task)) {
        if (manager.isConnected(id)) continue
        if (!store.has(id)) throw new Error(t('작업이 쓰는 접속이 지워졌어요'))
        const r = resolve(store.config(id), store.secrets(id), {}, true)
        if ('need' in r) throw new Error(t('비밀번호를 저장하지 않은 접속이라 예약 실행할 수 없어요: {name}', { name: store.config(id).name }))
        await manager.connect(id, { ...r, unattended: true })
        opened.push(id)
      }
      run = await executeTask(task, 'sched-' + task.id.slice(0, 40))
    } catch (e) {
      run = { at: Date.now(), ok: false, message: errorMessage(e), ms: 0 }
    } finally {
      for (const id of opened) await manager.disconnect(id).catch(() => undefined)
      scheduledRunning.delete(task.id)
    }
    run.auto = true
    const fresh = store.tasks().find((x) => x.id === task.id)
    if (fresh) store.saveTask({ ...fresh, lastRun: run })
    if (!E2E && Notification.isSupported()) {
      new Notification({ title: run.ok ? t('예약 작업 완료: {name}', { name: task.name }) : t('예약 작업 실패: {name}', { name: task.name }), body: run.message.slice(0, 240) }).show()
    }
  }
  return ran
}

/** Started by Windows: run until nothing is due (Windows doesn't start a second one meanwhile), then quit unless the user opened the app */
async function runInBackground() {
  const done = new Set<string>()
  while (headless && (await schedulerTick(done)));
  // Give Windows time to take the notifications
  if (done.size && !E2E) await new Promise((r) => setTimeout(r, 3000))
  if (headless) app.quit()
}

/** Shows the window and starts what belongs to an open app */
function openApp() {
  headless = false
  createWindow()
  updater.initUpdater(() => readSettings())
  // Scheduler: look for due tasks every 30s (every 3s in e2e)
  setTimeout(() => void schedulerTick(), E2E ? 1000 : 5000)
  setInterval(() => void schedulerTick(), E2E ? 3000 : 30_000)
  void syncBackground(true).catch(() => undefined)
}

app.whenReady().then(() => {
  // Entra ID browser login (SQL Server) opens in the default browser
  setBrowserOpener((url) => shell.openExternal(url))
  // Native file for SQL Server Windows auth: resources/native when installed, node_modules in development
  setSspiBindingPath(app.isPackaged ? path.join(process.resourcesPath, 'native', 'kerberos.node') : path.join(app.getAppPath(), 'node_modules', 'kerberos', 'build', 'Release', 'kerberos.node'))
  if (!firstInstance) return
  const s = readSettings()
  setLang(resolveLang(s.language, app.getLocale()))
  applyTheme(s)
  zoomSetting = s.zoom
  // DuckDB engine is downloaded into the app data folder (only e2e may change the source)
  configureEngines({
    dir: path.join(app.getPath('userData'), 'engines'),
    ...(E2E && process.env.DBOARD_DUCKDB_URL && process.env.DBOARD_DUCKDB_SHA512 ? { source: { url: process.env.DBOARD_DUCKDB_URL, integrity: process.env.DBOARD_DUCKDB_SHA512 } } : {}),
  })
  // SQLite runs in a worker thread so long queries don't freeze the window
  try {
    setSqliteWorkerCode(fs.readFileSync(path.join(__dirname, 'sqlite-worker.cjs'), 'utf8'))
  } catch {
    setSqliteWorkerCode(null)
  }
  // Remove the default menu: its accelerators (Ctrl+C copy, Ctrl+W close window, etc.) intercepted keys before the renderer, breaking result-grid copy and tab close. Text-field copy/paste still works on Windows without the menu
  Menu.setApplicationMenu(null)
  registerIpc()
  if (process.platform === 'win32') app.setAppUserModelId('app.dboard.desktop')
  if (headless) void runInBackground()
  else openApp()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

let quitting = false
app.on('before-quit', (e) => {
  if (quitting) return
  quitting = true
  e.preventDefault()
  // Close open connections and quit (after 2s regardless if it takes too long)
  void Promise.race([manager.disconnectAll(), new Promise((r) => setTimeout(r, 2000))]).finally(() => app.quit())
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
