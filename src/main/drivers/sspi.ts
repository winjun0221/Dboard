// SQL Server Windows authentication: signs in as the current Windows account without a password (SSPI Negotiate = Kerberos, falling back to NTLM)
// Windows security functions are called through the kerberos package's native file kerberos.node (N-API); only that file ships, in resources/native
// tedious doesn't know SSPI, so it takes the 'ntlm' path and two spots are patched for this connection only: the LOGIN7 SSPI field gets Windows's first token, and server SSPI tokens are answered by asking Windows for the next step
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
/** kerberos package: GSS_MECH_OID_SPNEGO → Windows Negotiate package */
const MECH_SPNEGO = 6

let bindingPath: string | null = null
/** Location of kerberos.node (installed: resources/native, dev: node_modules); set by main.ts */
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
  first: Buffer
  step(challenge: Buffer): Promise<Buffer>
}

/** Starts a Windows security context. spn = MSSQLSvc/host:port (if Kerberos can't find this name, Negotiate falls back to NTLM) */
export async function startSspi(spn: string): Promise<SspiLogin> {
  const b = load()
  const client = await new Promise<NativeClient>((ok, no) => b.initializeClient(spn, { mechOID: MECH_SPNEGO }, (e, c) => (e ? no(e) : ok(c))))
  const step = (challenge: Buffer | null) =>
    new Promise<Buffer>((ok, no) => client.step(challenge ? challenge.toString('base64') : '', (e, out) => (e ? no(e) : ok(Buffer.from(out ?? '', 'base64')))))
  const first = await step(null)
  if (!first.length) throw new Error(t('Windows가 로그인 토큰을 만들지 못했어요'))
  return { first, step }
}

// LOGIN7 SSPI field swap: a setter on Login7Payload.sspi, active only (synchronously) while this connection builds LOGIN7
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

/** Strips the leading SSPI token (0xED + 2-byte length) from the server response; tedious would parse it as NTLM and fail on short tokens */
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

/** Makes this tedious connection log in via SSPI (build authentication as { type: 'ntlm' }) */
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
