// Manages open connections: per config a tunnel (SSH/proxy), a metadata connection (per DB for PostgreSQL), and one connection per SQL editor tab
// Dropped connections are reopened on next use (tunnel first). No Electron dependency, so tests use it directly
import { t } from '../shared/i18n'
import { splitSql } from '../shared/sql'
import { dialectOf, isFileDriver, type ConnectionConfig, type ProxyConfig } from '../shared/types'
import type { DriverModule, Endpoint, Session } from './drivers/base'
import { driverOf } from './drivers'
import { openChain, openProxyForward, type HopSpec, type HostKeys, type SshSecrets, type Tunnel } from './tunnel'
import { errorMessage } from './errors'

export interface Resolved {
  config: ConnectionConfig
  password: string
  sshPassword: string
  sshPassphrase: string
  jumpSecrets?: SshSecrets[]
  proxyPassword?: string
  /** SSL private key passphrase / Oracle wallet password */
  sslPassphrase?: string
  /** Unattended (scheduled run): never show the browser login window */
  unattended?: boolean
}

export function proxyOf(c: ConnectionConfig): ProxyConfig | null {
  const p = c.proxy
  return p && p.type !== 'none' && p.host && p.port ? p : null
}

/** Nearest to this PC first: jump hosts, then the connection's SSH server */
export function hopsOf(r: Resolved): HopSpec[] {
  const ssh = r.config.ssh
  const jumps = ssh.jumps ?? []
  return [
    ...jumps.map((j, i) => ({ hop: j, secrets: r.jumpSecrets?.[i] ?? { password: '', passphrase: '' } })),
    { hop: ssh, secrets: { password: r.sshPassword, passphrase: r.sshPassphrase } },
  ]
}

const PING: Partial<Record<string, string>> = { oracle: 'SELECT 1 FROM dual' }

export class Live {
  readonly mod: DriverModule
  private meta = new Map<string, Promise<Session>>()
  /** All connections opened for this config (all considered dead if the tunnel drops) */
  private sessions = new Set<Session>()
  private tunnel: Tunnel | null = null
  private opening: Promise<Endpoint> | null = null
  private timer: ReturnType<typeof setInterval> | null = null
  version = ''
  newHostKey: string | null = null

  constructor(readonly r: Resolved, private hostKeys: HostKeys) {
    this.mod = driverOf(r.config.driver)
  }

  get config() {
    return this.r.config
  }

  get defaultDb(): string {
    return this.mod.defaultDatabase(this.r.config)
  }

  private get tunneled() {
    const c = this.r.config
    return !isFileDriver(c.driver) && (c.ssh.enabled || !!proxyOf(c))
  }

  /** Address to the DB: config host if direct, else 127.0.0.1:tunnel port (tunnel reopened if dropped) */
  private endpoint(): Promise<Endpoint> {
    const c = this.r.config
    const direct: Endpoint = { host: c.host, port: c.port }
    if (!this.tunneled) return Promise.resolve(direct)
    if (this.tunnel && !this.tunnel.closed) return Promise.resolve({ host: '127.0.0.1', port: this.tunnel.port })
    this.opening ??= (async () => {
      const proxy = proxyOf(c)
      const ps = proxy ? { config: proxy, password: this.r.proxyPassword ?? '' } : undefined
      const tn = c.ssh.enabled ? await openChain(hopsOf(this.r), direct, this.hostKeys, ps) : await openProxyForward(ps!, direct)
      if (tn.newHostKey) this.newHostKey = tn.newHostKey
      tn.onClose(() => {
        for (const s of this.sessions) s.dead = true
      })
      this.tunnel = tn
      return { host: '127.0.0.1', port: tn.port }
    })().finally(() => {
      this.opening = null
    })
    return this.opening
  }

  async start() {
    const s = await this.metaSession()
    this.version = await this.mod.version(s)
    const sec = this.r.config.keepAlive ?? 0
    if (sec > 0 && !isFileDriver(this.r.config.driver)) {
      this.timer = setInterval(() => this.ping(), Math.max(10, sec) * 1000)
      this.timer.unref?.()
    }
  }

  /** Keep-alive: lightweight query on idle connections only (failure marks the connection dead; reopened next time) */
  private ping() {
    const sql = PING[this.mod.dialect] ?? 'SELECT 1'
    for (const s of this.sessions) {
      if (s.dead || s.busy) continue
      void s.query(sql).catch(() => {
        s.dead = true
      })
    }
  }

  async open(db: string): Promise<Session> {
    const c = this.r.config
    const endpoint = await this.endpoint()
    let s: Session
    try {
      s = await this.mod.open({ config: c, endpoint, password: this.r.password, database: db, sslPassphrase: this.r.sslPassphrase ?? '', tunneled: this.tunneled, unattended: this.r.unattended })
    } catch (e) {
      // If the tunnel could not reach the DB, report its reason instead of the driver's generic 'connection lost'
      const why = this.tunnel?.takeError()
      throw why ? new Error(why) : e
    }
    try {
      if (c.readOnly === true) await s.applyReadOnly()
      await this.runInit(s)
    } catch (e) {
      await s.close().catch(() => undefined)
      throw e
    }
    this.sessions.add(s)
    const close = s.close.bind(s)
    s.close = () => {
      this.sessions.delete(s)
      return close()
    }
    return s
  }

  private async runInit(s: Session) {
    const sql = this.r.config.initSql?.trim()
    if (!sql) return
    for (const st of splitSql(sql, dialectOf(this.r.config.driver))) {
      try {
        await s.exec(st.text)
      } catch (e) {
        const head = st.text.length > 80 ? st.text.slice(0, 80) + '…' : st.text
        throw new Error(t('연결 후 실행할 SQL이 실패했어요 ({sql}): {error}', { sql: head, error: errorMessage(e) }))
      }
    }
  }

  /** Metadata and table-data connection; only PostgreSQL gets one per DB */
  async metaSession(db = ''): Promise<Session> {
    const key = this.mod.perDatabase ? db || this.defaultDb : ''
    const cur = this.meta.get(key)
    if (cur) {
      const s = await cur.catch(() => null)
      if (s && !s.dead) return s
      this.meta.delete(key)
      void s?.close().catch(() => undefined)
    }
    const p = this.open(this.mod.perDatabase ? key : this.r.config.database)
    this.meta.set(key, p)
    p.catch(() => this.meta.delete(key))
    return p
  }

  async close() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    const all = [...this.meta.values()]
    this.meta.clear()
    await Promise.all(all.map((p) => p.then((s) => s.close()).catch(() => undefined)))
    this.tunnel?.close()
  }
}

interface Editor {
  connId: string
  db: string
  schema: string
  session: Promise<Session>
}

export class Manager {
  private live = new Map<string, Live>()
  private connecting = new Map<string, Promise<Live>>()
  private editors = new Map<string, Editor>()

  constructor(private hostKeys: HostKeys) {}

  async connect(id: string, r: Resolved): Promise<Live> {
    const cur = this.live.get(id)
    if (cur) return cur
    const pending = this.connecting.get(id)
    if (pending) return pending
    const p = (async () => {
      const live = new Live(r, this.hostKeys)
      try {
        await live.start()
      } catch (e) {
        await live.close()
        throw e
      }
      this.live.set(id, live)
      return live
    })()
    this.connecting.set(id, p)
    try {
      return await p
    } finally {
      this.connecting.delete(id)
    }
  }

  isConnected(id: string) {
    return this.live.has(id)
  }

  connectedIds() {
    return [...this.live.keys()]
  }

  get(id: string): Live {
    const l = this.live.get(id)
    if (!l) throw new Error(t('연결되지 않았어요. 먼저 연결해 주세요.'))
    return l
  }

  async disconnect(id: string) {
    for (const [key, e] of [...this.editors]) if (e.connId === id) await this.closeEditor(key)
    const l = this.live.get(id)
    this.live.delete(id)
    await l?.close()
  }

  async disconnectAll() {
    await Promise.all([...this.live.keys()].map((id) => this.disconnect(id)))
  }

  /** Editor tab connection: on DB change use USE if possible, otherwise reopen; schema via search_path */
  async editorSession(connId: string, tabKey: string, db: string, schema: string, readOnly = false): Promise<Session> {
    const live = this.get(connId)
    const want = db || live.defaultDb
    let e = this.editors.get(tabKey)
    if (e && e.connId !== connId) {
      await this.closeEditor(tabKey)
      e = undefined
    }
    if (e) {
      const s = await e.session.catch(() => null)
      if (!s || s.dead) {
        this.editors.delete(tabKey)
        e = undefined
        // Uncommitted work was lost with the dropped connection (manual commit); tell the user once instead of silently continuing
        if (s?.manualCommit) {
          void s.close().catch(() => undefined)
          throw new Error(t('연결이 끊겨서 커밋하지 않은 작업이 사라졌어요. 다시 실행하면 새로 연결해요.'))
        }
      } else {
        if (e.db !== want) {
          s.movePlace()
          if (await s.useDatabase(want)) e.db = want
          else {
            await this.closeEditor(tabKey)
            e = undefined
          }
        }
        if (e && e.schema !== schema) {
          s.movePlace()
          await s.setSchema(schema)
          e.schema = schema
        }
        if (e) return s
      }
    }
    const p = (async () => {
      const s = await live.open(want)
      try {
        if (readOnly) await s.applyReadOnly()
        if (want && live.mod.dialect !== 'postgres') await s.useDatabase(want)
        if (schema) await s.setSchema(schema)
      } catch (err) {
        await s.close().catch(() => undefined)
        throw err
      }
      return s
    })()
    this.editors.set(tabKey, { connId, db: want, schema, session: p })
    p.catch(() => {
      if (this.editors.get(tabKey)?.session === p) this.editors.delete(tabKey)
    })
    return p
  }

  /** null if none open (nothing to commit or roll back) */
  async existingEditor(tabKey: string, connId?: string): Promise<Session | null> {
    const e = this.editors.get(tabKey)
    if (!e || (connId !== undefined && e.connId !== connId)) return null
    const s = await e.session.catch(() => null)
    return s && !s.dead ? s : null
  }

  async cancel(tabKey: string) {
    const e = this.editors.get(tabKey)
    if (!e) return
    const s = await e.session.catch(() => null)
    await s?.cancel()
  }

  async closeEditor(tabKey: string) {
    const e = this.editors.get(tabKey)
    if (!e) return
    this.editors.delete(tabKey)
    const s = await e.session.catch(() => null)
    await s?.close().catch(() => undefined)
  }
}
