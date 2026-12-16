// 설정 폴더의 파일들: 접속 정보(connections.json, 비밀번호는 Windows 암호화), 실행 기록, SSH 호스트 키
// 암호화는 바깥에서 넣어 준다(앱: Electron safeStorage = Windows DPAPI, 테스트: 가짜). 비밀 값은 화면으로 돌려주지 않는다.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { t } from '../shared/i18n'
import { isFileDriver, isSecretName, type ConnectionConfig, type ConnectionInfo, type HistoryEntry, type SavedTask, type SecretName, type SecretsInput } from '../shared/types'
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

  /** 임시 파일에 쓰고 바꿔치기 (쓰다가 꺼져도 원래 파일이 깨지지 않게) */
  writeJson(name: string, value: unknown) {
    fs.mkdirSync(this.dir, { recursive: true })
    const tmp = this.file(name + '.tmp')
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2))
    fs.renameSync(tmp, this.file(name))
  }

  // ───────── 접속 정보 ─────────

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

  /** 저장된 비밀 값 (메인 안에서만) */
  secrets(id: string): Partial<Record<SecretName, string>> {
    const s = this.readAll().find((c) => c.id === id)
    const out: Partial<Record<SecretName, string>> = {}
    if (!s?.secrets) return out
    for (const [k, enc] of Object.entries(s.secrets)) {
      if (!isSecretName(k) || !enc) continue
      try {
        out[k] = this.crypto.decrypt(enc)
      } catch {
        // 다른 PC·사용자로 옮긴 파일 등 — 풀 수 없으면 없는 것으로 (다시 물어봄)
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
    // 쓰지 않게 된 비밀 값은 지운다 (SSH 끔, 인증 방식 바꿈)
    if (!config.ssh.enabled || config.ssh.auth !== 'password') delete secrets.sshPassword
    if (!config.ssh.enabled || config.ssh.auth !== 'key') delete secrets.sshPassphrase
    if (isFileDriver(config.driver)) delete secrets.password
    // 없어진 경유 서버·바뀐 인증 방식의 비밀 값, 안 쓰는 프록시·SSL 비밀 값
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

  // ───────── 마스터 비밀번호로 다시 감쌀 때 ─────────

  /** 모든 접속의 비밀 값 (풀 수 없는 것은 뺌) */
  exportSecrets(): Record<string, Record<string, string>> {
    const out: Record<string, Record<string, string>> = {}
    for (const c of this.readAll()) out[c.id] = this.secrets(c.id) as Record<string, string>
    return out
  }

  /** 비밀 값을 지금 암호화로 다시 넣는다 (없는 접속은 무시) */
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

  // ───────── 저장한 작업 ─────────

  tasks(): SavedTask[] {
    const v = this.readJson<{ tasks?: SavedTask[] }>('tasks.json', {})
    return Array.isArray(v.tasks) ? v.tasks.filter((x) => x && typeof x.id === 'string') : []
  }

  saveTask(task: SavedTask): SavedTask {
    const list = this.tasks()
    const id = task.id || crypto.randomUUID()
    const old = list.find((x) => x.id === id)
    // 예약을 바꾸면 그때부터 센다 (실행 결과만 바꿀 때는 그대로)
    const scheduleChanged = JSON.stringify(task.schedule ?? null) !== JSON.stringify(old?.schedule ?? null)
    // 실행 결과는 더 나중 것 (화면이 들고 있던 옛 값으로 예약 실행 결과를 덮지 않게)
    const lastRun = !task.lastRun ? old?.lastRun : !old?.lastRun || task.lastRun.at >= old.lastRun.at ? task.lastRun : old.lastRun
    const next: SavedTask = { ...task, id, lastRun, savedAt: scheduleChanged || !old ? Date.now() : (old.savedAt ?? task.savedAt) }
    this.writeJson('tasks.json', { version: 1, tasks: old ? list.map((x) => (x.id === id ? next : x)) : [...list, next] })
    return next
  }

  deleteTask(id: string) {
    this.writeJson('tasks.json', { version: 1, tasks: this.tasks().filter((x) => x.id !== id) })
  }

  /** 접속을 폴더로 묶기 (비밀 값·순서는 그대로) */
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

  // ───────── 실행 기록 ─────────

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

  // ───────── SSH 호스트 키 ─────────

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
