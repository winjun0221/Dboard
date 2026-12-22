// Files in the settings folder: connections (connections.json, passwords encrypted on Windows), run history, SSH host keys
// Encryption is injected (app: Electron safeStorage = Windows DPAPI; tests: fake). Secrets are never returned to the renderer
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { t } from '../shared/i18n'
import { isSecretName, needsPassword, type ConnectionConfig, type ConnectionInfo, type HistoryEntry, type SavedTask, type SecretName, type SecretsInput } from '../shared/types'
import { MAX_DASHBOARDS, type Dashboard } from '../shared/dashboard'
import type { HostKeys } from './tunnel'

export interface Crypto {
  available(): boolean
  encrypt(plain: string): string
  decrypt(cipher: string): string
}

interface Stored extends ConnectionConfig {
  secrets: Partial<Record<SecretName, string>>
}

const MAX_HISTORY = 1000

export class Store {
  constructor(private dir: string, private crypto: Crypto) {}

  private file(name: string) {
    return path.join(this.dir, name)
  }

  readJson<T>(name: string, fallback: T): T {
    try {
      return JSON.parse(fs.readFileSync(this.file(name), 'utf8')) as T
    } catch {
      return fallback
    }
  }

  /** Write to a temp file then swap, so a crash mid-write cannot corrupt the original */
  writeJson(name: string, value: unknown) {
    fs.mkdirSync(this.dir, { recursive: true })
    const tmp = this.file(name + '.tmp')
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2))
    fs.renameSync(tmp, this.file(name))
  }

  private readAll(): Stored[] {
    const v = this.readJson<{ connections?: Stored[] }>('connections.json', {})
    return Array.isArray(v.connections) ? v.connections.filter((c) => c && typeof c.id === 'string') : []
  }

  private writeAll(list: Stored[]) {
    this.writeJson('connections.json', { version: 1, connections: list })
  }

  private info(s: Stored): ConnectionInfo {
    const { secrets, ...config } = s
    const saved: Partial<Record<SecretName, boolean>> = { password: false, sshPassword: false, sshPassphrase: false }
    for (const [k, v] of Object.entries(secrets ?? {})) if (isSecretName(k) && v) saved[k] = true
    return { ...config, saved }
  }

  list(): ConnectionInfo[] {
    return this.readAll().map((s) => this.info(s))
  }

  has(id: string): boolean {
    return this.readAll().some((c) => c.id === id)
  }

  config(id: string): ConnectionConfig {
    const s = this.readAll().find((c) => c.id === id)
    if (!s) throw new Error(t('접속 정보를 찾지 못했어요'))
    const { secrets: _s, ...config } = s
    void _s
    return config
  }

  secrets(id: string): Partial<Record<SecretName, string>> {
    const s = this.readAll().find((c) => c.id === id)
    const out: Partial<Record<SecretName, string>> = {}
    if (!s?.secrets) return out
    for (const [k, enc] of Object.entries(s.secrets)) {
      if (!isSecretName(k) || !enc) continue
      try {
        out[k] = this.crypto.decrypt(enc)
      } catch {
        // Undecryptable (e.g. file moved to another PC/user): treat as missing and ask again
      }
    }
    return out
  }

  save(config: ConnectionConfig, input: SecretsInput): ConnectionInfo {
    const list = this.readAll()
    const id = config.id || crypto.randomUUID()
    const old = list.find((c) => c.id === id)
    const secrets: Partial<Record<SecretName, string>> = config.savePassword ? { ...(old?.secrets ?? {}) } : {}
    if (config.savePassword) {
      for (const [k, v] of Object.entries(input)) {
        if (!isSecretName(k) || v === undefined) continue
        if (v === '') delete secrets[k]
        else {
          if (!this.crypto.available()) throw new Error(t('이 PC에서는 비밀번호를 안전하게 저장할 수 없어요. "비밀번호 저장"을 끄고 연결할 때마다 입력해 주세요.'))
          secrets[k] = this.crypto.encrypt(v)
        }
      }
    }
    // Drop secrets that are no longer used (SSH off, auth method changed)
    if (!config.ssh.enabled || config.ssh.auth !== 'password') delete secrets.sshPassword
    if (!config.ssh.enabled || config.ssh.auth !== 'key') delete secrets.sshPassphrase
    if (!needsPassword(config)) delete secrets.password
    // Secrets of removed jump hosts or changed auth methods, and unused proxy/SSL secrets
    const jumps = new Map((config.ssh.enabled ? (config.ssh.jumps ?? []) : []).map((j) => [j.id, j.auth]))
    for (const k of Object.keys(secrets) as SecretName[]) {
      const m = /^jump(Password|Passphrase):(.+)$/.exec(k)
      if (m && jumps.get(m[2]) !== (m[1] === 'Password' ? 'password' : 'key')) delete secrets[k]
    }
    if (!config.proxy || config.proxy.type === 'none' || !config.proxy.user) delete secrets.proxyPassword
    if (config.ssl === 'off' || (!config.sslFiles?.key && !config.sslFiles?.wallet)) delete secrets.sslPassphrase
    const stored: Stored = { ...config, id, secrets }
    const next = old ? list.map((c) => (c.id === id ? stored : c)) : [...list, stored]
    this.writeAll(next)
    return this.info(stored)
  }

  exportSecrets(): Record<string, Record<string, string>> {
    const out: Record<string, Record<string, string>> = {}
    for (const c of this.readAll()) out[c.id] = this.secrets(c.id) as Record<string, string>
    return out
  }

  importSecrets(all: Record<string, Record<string, string>>) {
    this.writeAll(this.readAll().map((c) => {
      const plain = all[c.id] ?? {}
      const secrets: Partial<Record<SecretName, string>> = {}
      for (const [k, v] of Object.entries(plain)) if (isSecretName(k) && v) secrets[k] = this.crypto.encrypt(v)
      return { ...c, secrets }
    }))
  }

  clearSecrets() {
    this.writeAll(this.readAll().map((c) => ({ ...c, secrets: {} })))
  }

  remove(id: string) {
    this.writeAll(this.readAll().filter((c) => c.id !== id))
  }

  duplicate(id: string, nameSuffix: string): ConnectionInfo {
    const list = this.readAll()
    const s = list.find((c) => c.id === id)
    if (!s) throw new Error(t('접속 정보를 찾지 못했어요'))
    const copy: Stored = { ...s, id: crypto.randomUUID(), name: s.name + nameSuffix, secrets: { ...s.secrets } }
    const i = list.indexOf(s)
    list.splice(i + 1, 0, copy)
    this.writeAll(list)
    return this.info(copy)
  }

  tasks(): SavedTask[] {
    const v = this.readJson<{ tasks?: SavedTask[] }>('tasks.json', {})
    return Array.isArray(v.tasks) ? v.tasks.filter((x) => x && typeof x.id === 'string') : []
  }

  saveTask(task: SavedTask): SavedTask {
    const list = this.tasks()
    const id = task.id || crypto.randomUUID()
    const old = list.find((x) => x.id === id)
    // Changing the schedule restarts the count (saving only a run result keeps it)
    const scheduleChanged = JSON.stringify(task.schedule ?? null) !== JSON.stringify(old?.schedule ?? null)
    // Keep the newer run result, so a stale value held by the UI does not overwrite a scheduled run's result
    const lastRun = !task.lastRun ? old?.lastRun : !old?.lastRun || task.lastRun.at >= old.lastRun.at ? task.lastRun : old.lastRun
    const next: SavedTask = { ...task, id, lastRun, savedAt: scheduleChanged || !old ? Date.now() : (old.savedAt ?? task.savedAt) }
    this.writeJson('tasks.json', { version: 1, tasks: old ? list.map((x) => (x.id === id ? next : x)) : [...list, next] })
    return next
  }

  deleteTask(id: string) {
    this.writeJson('tasks.json', { version: 1, tasks: this.tasks().filter((x) => x.id !== id) })
  }

  dashboards(): Dashboard[] {
    const v = this.readJson<{ dashboards?: Dashboard[] }>('dashboards.json', {})
    return Array.isArray(v.dashboards) ? v.dashboards.filter((x) => x && typeof x.id === 'string' && Array.isArray(x.tiles)) : []
  }

  saveDashboard(d: Dashboard): Dashboard {
    const list = this.dashboards()
    if (d.id && !list.some((x) => x.id === d.id)) throw new Error(t('지워진 대시보드예요'))
    if (!d.id && list.length >= MAX_DASHBOARDS) throw new Error(t('대시보드가 너무 많아요'))
    const next = { ...d, id: d.id || crypto.randomUUID() }
    this.writeJson('dashboards.json', { version: 1, dashboards: d.id ? list.map((x) => (x.id === d.id ? next : x)) : [...list, next] })
    return next
  }

  /** All or none; a name that is taken gets a number */
  addDashboards(add: Dashboard[]): Dashboard[] {
    const list = this.dashboards()
    if (list.length + add.length > MAX_DASHBOARDS) throw new Error(t('대시보드가 너무 많아요'))
    const names = new Set(list.map((x) => x.name))
    const next = add.map((d) => {
      let name = d.name
      for (let i = 2; names.has(name); i++) name = `${d.name} (${i})`
      names.add(name)
      return { ...d, id: crypto.randomUUID(), name }
    })
    this.writeJson('dashboards.json', { version: 1, dashboards: [...list, ...next] })
    return next
  }

  deleteDashboard(id: string) {
    this.writeJson('dashboards.json', { version: 1, dashboards: this.dashboards().filter((x) => x.id !== id) })
  }

  setFolder(ids: string[], folder: string) {
    const set = new Set(ids)
    this.writeAll(this.readAll().map((c) => (set.has(c.id) ? { ...c, folder } : c)))
  }

  move(id: string, to: number) {
    const list = this.readAll()
    const i = list.findIndex((c) => c.id === id)
    if (i < 0) return
    const [item] = list.splice(i, 1)
    list.splice(Math.max(0, Math.min(list.length, to)), 0, item)
    this.writeAll(list)
  }

  history(search: string, limit: number): HistoryEntry[] {
    const list = this.readJson<HistoryEntry[]>('history.json', [])
    const s = search.trim().toLowerCase()
    return (Array.isArray(list) ? list : []).filter((h) => !s || h.sql.toLowerCase().includes(s) || h.connName.toLowerCase().includes(s)).slice(0, limit)
  }

  addHistory(e: Omit<HistoryEntry, 'id'>) {
    const list = this.readJson<HistoryEntry[]>('history.json', [])
    const arr = Array.isArray(list) ? list : []
    const id = (arr[0]?.id ?? 0) + 1
    this.writeJson('history.json', [{ ...e, id, sql: e.sql.slice(0, 100_000) }, ...arr].slice(0, MAX_HISTORY))
  }

  clearHistory() {
    this.writeJson('history.json', [])
  }

  hostKeys(): HostKeys & { forget(hostPort: string): void } {
    return {
      get: (hp) => this.readJson<Record<string, string>>('known_hosts.json', {})[hp],
      set: (hp, fp) => this.writeJson('known_hosts.json', { ...this.readJson<Record<string, string>>('known_hosts.json', {}), [hp]: fp }),
      forget: (hp) => {
        const all = this.readJson<Record<string, string>>('known_hosts.json', {})
        delete all[hp]
        this.writeJson('known_hosts.json', all)
      },
    }
  }
}
