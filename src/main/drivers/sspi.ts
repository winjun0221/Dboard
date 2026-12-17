// SQL Server "Windows 인증": 지금 Windows에 로그인한 계정으로 비밀번호 없이 (SSPI Negotiate = Kerberos, 안 되면 NTLM).
// Windows 보안 함수는 kerberos 패키지의 네이티브 파일(kerberos.node, N-API)로 부른다 — JS 부분은 묶지 않고 파일만 설치본 resources/native에 넣는다.
// tedious는 SSPI를 모르므로 'ntlm' 길을 타게 하고 두 곳을 이 연결에서만 바꾼다:
//  1) LOGIN7 패킷의 SSPI 칸: NTLM 협상 메시지 대신 Windows가 만든 첫 토큰
//  2) 서버가 SSPI 토큰을 보내면: 비밀번호로 NTLM 응답을 만드는 대신 Windows에 다음 단계를 물어 보냄
import { once } from 'node:events'
import path from 'node:path'
import type { Connection } from 'tedious'
import Login7Payload from 'tedious/lib/login7-payload'
import { TYPE } from 'tedious/lib/packet'
import { Login7TokenHandler } from 'tedious/lib/token/handler'
import { ConnectionError } from 'tedious/lib/errors'
import { t } from '../../shared/i18n'

interface NativeClient {
  step(challenge: string, cb: (err: Error | null, out: string) => void): void
}
interface Binding {
  initializeClient(service: string, options: { mechOID: number }, cb: (err: Error | null, c: NativeClient) => void): void
}
/** kerberos 패키지: GSS_MECH_OID_SPNEGO → Windows "Negotiate" 패키지 */
const MECH_SPNEGO = 6

let bindingPath: string | null = null
/** kerberos.node 위치 (main.ts: 설치본은 resources/native, 개발은 node_modules) */
export function setSspiBindingPath(p: string | null) {
  bindingPath = p
}
let binding: Binding | null = null
function load(): Binding {
  if (process.platform !== 'win32') throw new Error(t('Windows 인증은 Windows에서만 쓸 수 있어요'))
  if (binding) return binding
  const file = bindingPath ?? path.join(process.cwd(), 'node_modules', 'kerberos', 'build', 'Release', 'kerberos.node')
  const m = { exports: {} as Binding }
  process.dlopen(m, file)
  binding = m.exports
  return binding
}

export interface SspiLogin {
  /** LOGIN7에 넣을 첫 토큰 */
  first: Buffer
  /** 서버가 보낸 토큰 → 다음 토큰 */
  step(challenge: Buffer): Promise<Buffer>
}

/** Windows 보안 문맥 시작. spn = MSSQLSvc/호스트:포트 (Kerberos가 이 이름을 못 찾으면 Negotiate가 NTLM으로) */
export async function startSspi(spn: string): Promise<SspiLogin> {
  const b = load()
  const client = await new Promise<NativeClient>((ok, no) => b.initializeClient(spn, { mechOID: MECH_SPNEGO }, (e, c) => (e ? no(e) : ok(c))))
  const step = (challenge: Buffer | null) =>
    new Promise<Buffer>((ok, no) => client.step(challenge ? challenge.toString('base64') : '', (e, out) => (e ? no(e) : ok(Buffer.from(out ?? '', 'base64')))))
  const first = await step(null)
  if (!first.length) throw new Error(t('Windows가 로그인 토큰을 만들지 못했어요'))
  return { first, step }
}

// ── LOGIN7 SSPI 칸 바꾸기: Login7Payload.sspi에 setter를 걸고, 이 연결이 LOGIN7을 만드는 동안(동기)만 바꾼다 ──
const SLOT = Symbol('sspi')
let activeToken: Buffer | null = null
let installed = false
function installSetter() {
  if (installed) return
  installed = true
  Object.defineProperty(Login7Payload.prototype, 'sspi', {
    configurable: true,
    get(this: { [SLOT]?: Buffer }) {
      return this[SLOT]
    },
    set(this: { [SLOT]?: Buffer }, v: Buffer | undefined) {
      this[SLOT] = v !== undefined && activeToken ? activeToken : v
    },
  })
}

/** 서버 응답 맨 앞의 SSPI 토큰(0xED + 길이 2바이트)을 떼어 낸다 — tedious는 이것을 NTLM 모양으로 읽으려다 짧은 토큰에서 실패한다 */
export function takeSspiToken(buf: Buffer): { token: Buffer | null; rest: Buffer } {
  if (buf.length >= 3 && buf[0] === 0xed) {
    const len = buf.readUInt16LE(1)
    if (buf.length >= 3 + len) return { token: buf.subarray(3, 3 + len), rest: buf.subarray(3 + len) }
  }
  return { token: null, rest: buf }
}

type Internal = {
  messageIo: { readMessage(): Promise<AsyncIterable<Buffer>>; sendMessage(type: number, data: Buffer): void }
  createTokenStreamParser(message: Iterable<Buffer>, handler: Login7TokenHandler): NodeJS.EventEmitter
  wrapSocketError(e: unknown): Error
  sendLogin7Packet(): void
  performSentLogin7WithNTLMLogin(signal: AbortSignal): Promise<unknown>
}

async function abortRace<T>(signal: AbortSignal, fn: (aborted: Promise<never>) => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  let reject!: (e: unknown) => void
  const aborted = new Promise<never>((_, no) => (reject = no))
  aborted.catch(() => undefined)
  const onAbort = () => reject(signal.reason)
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    return await fn(aborted)
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/** 이 tedious 연결이 SSPI로 로그인하게 한다 (authentication은 { type: 'ntlm' }로 만들 것) */
export function useSspi(conn: Connection, login: SspiLogin) {
  installSetter()
  const c = conn as unknown as Internal
  const send = c.sendLogin7Packet
  c.sendLogin7Packet = function (this: Internal) {
    activeToken = login.first
    try {
      return send.call(this)
    } finally {
      activeToken = null
    }
  }
  c.performSentLogin7WithNTLMLogin = function (this: Internal, signal: AbortSignal) {
    return abortRace(signal, async (aborted) => {
      for (;;) {
        const message = await Promise.race([this.messageIo.readMessage().catch((e) => { throw this.wrapSocketError(e) }), aborted])
        const chunks: Buffer[] = []
        await Promise.race([(async () => { for await (const ch of message) chunks.push(ch) })(), aborted])
        const { token, rest } = takeSspiToken(Buffer.concat(chunks))
        const handler = new Login7TokenHandler(conn)
        const parser = this.createTokenStreamParser([rest], handler)
        const end = once(parser, 'end')
        end.catch(() => undefined)
        await Promise.race([end, aborted])
        if (handler.loginAckReceived) return handler.routingData
        if (handler.loginError) throw handler.loginError
        if (token) {
          const next = await Promise.race([login.step(token), aborted])
          this.messageIo.sendMessage(TYPE.NTLMAUTH_PKT, next)
          continue
        }
        throw new ConnectionError('Login failed.', 'ELOGIN')
      }
    })
  }
}
