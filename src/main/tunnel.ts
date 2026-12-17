// SSH 터널: SSH 서버에 붙은 뒤 이 PC의 127.0.0.1:임시 포트 → (SSH 서버에서 본) DB 주소:포트로 이어 준다.
// 경유 서버가 있으면 ssh -J처럼 차례로 잇는다: 첫 서버에 붙고, 그 연결 안에서 다음 서버의 SSH 포트로 통로를 열어 그 위에서 다시 로그인…
// 프록시가 있으면 첫 서버까지 프록시를 거친다. SSH 없이 프록시만 쓰면 DB까지 프록시로 잇는 로컬 포트를 연다.
// 호스트 키는 서버마다 처음 붙을 때 기억하고(TOFU), 다음부터 다르면 연결하지 않는다(중간자 공격 방지).
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import type { Duplex } from 'node:stream'
import { Client, utils, type ClientChannel } from 'ssh2'
import { t } from '../shared/i18n'
import type { ProxyConfig, SshHop } from '../shared/types'
import type { Endpoint } from './drivers/base'
import { proxyConnect } from './proxy'
import { errorMessage } from './errors'

export interface HostKeys {
  get(hostPort: string): string | undefined
  set(hostPort: string, fingerprint: string): void
}

export interface Tunnel {
  port: number
  /** 처음 본 호스트 키였으면 그 지문 (화면에 알려 줌, 서버가 여럿이면 서버별로) */
  newHostKey: string | null
  /** SSH 연결이 끊겼으면 true (다음에 새로 연다) */
  readonly closed: boolean
  /** 끊길 때 한 번 */
  onClose(fn: () => void): void
  /** 마지막으로 DB까지 잇지 못한 이유 (DB 드라이버는 "연결이 끊김"만 보므로 이것을 대신 보여 준다). 읽으면 지운다 */
  takeError(): string
  close(): void
}

export interface SshSecrets {
  password: string
  passphrase: string
}

export interface HopSpec {
  hop: SshHop
  secrets: SshSecrets
}

export interface ProxySpec {
  config: ProxyConfig
  password: string
}

/** SSH 에이전트 주소: SSH_AUTH_SOCK(있으면) → Windows OpenSSH 에이전트(서비스가 돌 때) → Pageant */
export function sshAgentPath(): string {
  const env = process.env.DBOARD_SSH_AGENT || process.env.SSH_AUTH_SOCK
  if (env) return env
  const pipe = '\\\\.\\pipe\\openssh-ssh-agent'
  if (process.platform === 'win32' && fs.existsSync(pipe)) return pipe
  return process.platform === 'win32' ? 'pageant' : ''
}

/** 개인 키에 암호가 걸려 있는지 (연결 전에 암호를 물어볼지) */
export function keyNeedsPassphrase(keyFile: string): boolean {
  try {
    const r = utils.parseKey(fs.readFileSync(keyFile))
    return r instanceof Error && /passphrase/i.test(r.message)
  } catch {
    return false
  }
}

const label = (h: SshHop) => `${h.host}:${h.port}`

/** SSH 서버 하나에 로그인. sock이 있으면 그 위에서 (프록시·앞 서버의 통로) */
function sshConnect(spec: HopSpec, sock: Duplex | undefined, keys: HostKeys): Promise<{ client: Client; newHostKey: string | null }> {
  const { hop: cfg, secrets } = spec
  const hostPort = label(cfg)
  let newHostKey: string | null = null
  let mismatch: { known: string; got: string } | null = null
  return new Promise((resolve, reject) => {
    let privateKey: Buffer | undefined
    if (cfg.auth === 'key') {
      try {
        privateKey = fs.readFileSync(cfg.keyFile)
      } catch {
        sock?.destroy()
        reject(new Error(t('SSH 개인 키 파일을 읽지 못했어요: {file}', { file: cfg.keyFile })))
        return
      }
    }
    const client = new Client()
    let settled = false
    client.on('error', (e) => {
      if (settled) return
      settled = true
      client.end()
      if (mismatch) reject(new Error(t('SSH 서버 {server}의 호스트 키가 처음과 달라요. 서버를 바꾼 게 아니라면 연결하지 마세요.\n저장된 키: {known}\n받은 키: {got}', { server: hostPort, ...mismatch })))
      else if (cfg.auth === 'agent' && /authentication methods failed/i.test(e.message)) reject(new Error(t('SSH 연결 실패 ({server}): SSH 에이전트의 키로 로그인하지 못했어요. 에이전트(OpenSSH agent·Pageant)가 켜져 있고 키가 들어 있는지, 서버에 그 공개 키가 등록돼 있는지 확인해 주세요.', { server: hostPort })))
      else reject(new Error(t('SSH 연결 실패 ({server}): {error}', { server: hostPort, error: errorMessage(e) })))
    })
    client.on('ready', () => {
      if (settled) return
      settled = true
      resolve({ client, newHostKey })
    })
    client.connect({
      host: cfg.host,
      port: cfg.port,
      ...(sock ? { sock } : {}),
      username: cfg.user,
      readyTimeout: 20_000,
      keepaliveInterval: 30_000,
      ...(cfg.auth === 'key' ? { privateKey, passphrase: secrets.passphrase || undefined } : cfg.auth === 'agent' ? { agent: sshAgentPath() || undefined } : { password: secrets.password }),
      hostVerifier: (key: Buffer) => {
        const fp = 'SHA256:' + crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '')
        const known = keys.get(hostPort)
        if (!known) {
          keys.set(hostPort, fp)
          newHostKey = fp
          return true
        }
        if (known === fp) return true
        mismatch = { known, got: fp }
        return false
      },
    })
  })
}

/** SSH 연결 안에서 host:port로 가는 통로 */
function forward(client: Client, host: string, port: number): Promise<ClientChannel> {
  return new Promise((resolve, reject) => client.forwardOut('127.0.0.1', 0, host, port, (err, stream) => (err ? reject(err) : resolve(stream))))
}

/** 127.0.0.1:임시 포트에서 받아, 들어온 연결마다 dial()로 이어 준다 */
function listen(dial: () => Promise<Duplex>, onError: (e: Error) => void): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((sock) => {
      sock.pause()
      dial().then(
        (stream) => {
          sock.pipe(stream).pipe(sock)
          sock.resume()
          const end = () => {
            sock.destroy()
            stream.destroy()
          }
          sock.on('error', end)
          stream.on('error', end)
          sock.on('close', () => stream.end())
          stream.on('close', () => sock.destroy())
        },
        (e: Error) => {
          onError(e)
          sock.destroy()
        },
      )
    })
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve(server)
    })
  })
}

interface Made extends Tunnel {
  markClosed(): void
  setError(e: Error): void
}

function makeTunnel(server: net.Server, newHostKey: string | null, shutdown: () => void): Made {
  let closed = false
  let error = ''
  const listeners: (() => void)[] = []
  const markClosed = () => {
    if (closed) return
    closed = true
    server.close()
    shutdown()
    for (const fn of listeners.splice(0)) fn()
  }
  return {
    port: (server.address() as net.AddressInfo).port,
    newHostKey,
    get closed() {
      return closed
    },
    onClose(fn) {
      if (closed) fn()
      else listeners.push(fn)
    },
    takeError() {
      const e = error
      error = ''
      return e
    },
    close: markClosed,
    markClosed,
    setError(e) {
      error = errorMessage(e)
    },
  }
}

/** SSH 서버들을 차례로 거쳐 target까지 (hops[0]이 이 PC에서 가장 가까운 서버) */
export async function openChain(hops: HopSpec[], target: Endpoint, keys: HostKeys, proxy?: ProxySpec): Promise<Tunnel> {
  if (!hops.length) throw new Error(t('SSH 서버가 없어요'))
  const clients: Client[] = []
  const fresh: string[] = []
  const endAll = () => {
    for (const c of [...clients].reverse()) c.end()
  }
  try {
    let sock: Duplex | undefined = proxy ? await proxyConnect(proxy.config, proxy.password, hops[0].hop.host, hops[0].hop.port) : undefined
    for (let i = 0; i < hops.length; i++) {
      if (i > 0) {
        const prev = hops[i - 1].hop
        const next = hops[i].hop
        sock = await forward(clients[i - 1], next.host, next.port).catch((e: Error) => {
          throw new Error(t('SSH 서버 {from}에서 {to}로 가지 못했어요: {error}', { from: label(prev), to: label(next), error: errorMessage(e) }))
        })
      }
      const { client, newHostKey } = await sshConnect(hops[i], sock, keys)
      clients.push(client)
      if (newHostKey) fresh.push(hops.length > 1 ? `${label(hops[i].hop)} ${newHostKey}` : newHostKey)
    }
  } catch (e) {
    endAll()
    throw e
  }
  const last = clients[clients.length - 1]
  let tunnel: Made | null = null
  let server: net.Server
  try {
    server = await listen(
      () =>
        forward(last, target.host, target.port).catch((e: Error) => {
          throw new Error(t('SSH 서버에서 DB({host}:{port})로 가지 못했어요: {error}', { host: target.host, port: target.port, error: errorMessage(e) }))
        }),
      (e) => tunnel?.setError(e),
    )
  } catch (e) {
    endAll()
    throw e
  }
  tunnel = makeTunnel(server, fresh.length ? fresh.join(', ') : null, endAll)
  // 어느 서버든 끊기면 그 뒤 연결도 끊긴다 → 터널 전체를 닫고 다음에 새로 연다
  const made = tunnel
  for (const c of clients) c.on('close', () => made.markClosed())
  for (const c of clients) c.on('error', () => made.markClosed())
  return made
}

/** SSH 서버 하나 (예전 모양) */
export function openTunnel(cfg: SshHop, secrets: SshSecrets, target: Endpoint, keys: HostKeys, proxy?: ProxySpec): Promise<Tunnel> {
  return openChain([{ hop: cfg, secrets }], target, keys, proxy)
}

/** SSH 없이 프록시만: 127.0.0.1:임시 포트 → 프록시 → target */
// (DB까지 미리 붙어 보지 않는다: MySQL은 인사 전에 끊긴 연결을 세어 그 호스트를 막는다 — 오류는 takeError로 알림)
export async function openProxyForward(proxy: ProxySpec, target: Endpoint): Promise<Tunnel> {
  let tunnel: Made | null = null
  const server = await listen(() => proxyConnect(proxy.config, proxy.password, target.host, target.port), (e) => tunnel?.setError(e))
  tunnel = makeTunnel(server, null, () => undefined)
  return tunnel
}
