// 열린 연결 관리: 접속 정보 하나당 터널(SSH·프록시) + 시스템 표 읽는 연결(PostgreSQL은 DB마다) + SQL 편집기 탭마다 연결 하나
// 끊긴 연결은 다음에 쓸 때 새로 연다 (터널이 끊겼으면 터널부터). Electron을 쓰지 않아서 테스트에서 그대로 쓴다.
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
  /** 경유 서버마다 (config.ssh.jumps 순서) */
  jumpSecrets?: SshSecrets[]
  proxyPassword?: string
  /** SSL 개인 키 암호 · Oracle 지갑 암호 */
  sslPassphrase?: string
  /** 사람이 없는 연결(예약 실행): 브라우저 로그인 창을 띄우지 않는다 */
  unattended?: boolean
}

/** 쓰는 프록시 (없으면 null) */
export function proxyOf(c: ConnectionConfig): ProxyConfig | null {
  const p = c.proxy
  return p && p.type !== 'none' && p.host && p.port ? p : null
}

/** 이 PC에서 가까운 것부터: 경유 서버들 → 접속의 SSH 서버 */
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
  /** 이 접속으로 연 연결 전부 (터널이 끊기면 모두 끊긴 것으로) */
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

  /** 터널로 가야 하는지 */
  private get tunneled() {
    const c = this.r.config
    return !isFileDriver(c.driver) && (c.ssh.enabled || !!proxyOf(c))
  }

  /** DB로 가는 주소: 직접이면 접속 정보의 호스트, 터널이면 127.0.0.1:터널 포트 (끊겼으면 새로 연다) */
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

  /** 처음 연결: 터널 + 시스템 표 연결로 확인 */
  async start() {
    const s = await this.metaSession()
    this.version = await this.mod.version(s)
    const sec = this.r.config.keepAlive ?? 0
    if (sec > 0 && !isFileDriver(this.r.config.driver)) {
      this.timer = setInterval(() => this.ping(), Math.max(10, sec) * 1000)
      this.timer.unref?.()
    }
  }

  /** 연결 유지: 쉬고 있는 연결에만 가벼운 쿼리 (실패하면 그 연결은 끊긴 것 — 다음에 새로 연다) */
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
      // 터널이 DB까지 잇지 못했으면 드라이버의 "연결이 끊김" 대신 그 이유를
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

  /** 접속 정보의 "연결 후 실행할 SQL" */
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

  /** 시스템 표 읽기·표 데이터용 연결. PostgreSQL만 DB마다 따로 */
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

  /** 터널을 열고 시스템 표 연결로 확인. 이미 열려 있으면 그대로 */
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

  /** 편집기 탭의 연결. DB가 바뀌면 USE(되면) 아니면 새로 열고, 스키마는 search_path */
  async editorSession(connId: string, tabKey: string, db: string, schema: string): Promise<Session> {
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
        // 수동 커밋 중이었으면 커밋하지 않은 작업이 사라졌다 — 모르고 이어서 실행하지 않게 한 번 알린다
        if (s?.manualCommit) {
          void s.close().catch(() => undefined)
          throw new Error(t('연결이 끊겨서 커밋하지 않은 작업이 사라졌어요. 다시 실행하면 새로 연결해요.'))
        }
      } else {
        if (e.db !== want) {
          if (await s.useDatabase(want)) e.db = want
          else {
            await this.closeEditor(tabKey)
            e = undefined
          }
        }
        if (e && e.schema !== schema) {
          await s.setSchema(schema)
          e.schema = schema
        }
        if (e) return s
      }
    }
    const p = (async () => {
      const s = await live.open(want)
      try {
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

  /** 이미 열린 편집기 연결 (없으면 null — 커밋·롤백할 것도 없다) */
  async existingEditor(tabKey: string): Promise<Session | null> {
    const e = this.editors.get(tabKey)
    if (!e) return null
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
