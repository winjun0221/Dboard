// TCP connection to host:port through a proxy (SOCKS5 or HTTP CONNECT), hand-rolled since only a few bytes are exchanged
// Name resolution is done by the proxy (SOCKS5 sends the domain name as-is, i.e. socks5h)
import net from 'node:net'
import { t, tk } from '../shared/i18n'
import type { ProxyConfig } from '../shared/types'
import { errorMessage } from './errors'

const TIMEOUT = 20_000
const SOCKS_UNKNOWN = tk('알 수 없는 오류')

const SOCKS_ERRORS: Record<number, string> = {
  1: tk('프록시 서버 오류'),
  2: tk('프록시 규칙이 막음'),
  3: tk('네트워크에 닿을 수 없음'),
  4: tk('호스트에 닿을 수 없음'),
  5: tk('연결 거부'),
  6: tk('시간 초과'),
  7: tk('지원하지 않는 명령'),
  8: tk('지원하지 않는 주소 형식'),
}

/** Read from the socket until done(buf) is satisfied; leftover bytes are pushed back onto the socket */
function readUntil(sock: net.Socket, done: (buf: Buffer) => number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0)
    const onData = (d: Buffer) => {
      buf = Buffer.concat([buf, d])
      const n = done(buf)
      if (n < 0) return
      cleanup()
      if (buf.length > n) sock.unshift(buf.subarray(n))
      resolve(buf.subarray(0, n))
    }
    const onEnd = () => {
      cleanup()
      reject(new Error(t('프록시가 연결을 끊었어요')))
    }
    const onError = (e: Error) => {
      cleanup()
      reject(e)
    }
    const cleanup = () => {
      sock.off('data', onData)
      sock.off('end', onEnd)
      sock.off('error', onError)
    }
    sock.on('data', onData)
    sock.on('end', onEnd)
    sock.on('error', onError)
  })
}

const exactly = (n: number) => (b: Buffer) => (b.length >= n ? n : -1)

async function socks5(sock: net.Socket, p: ProxyConfig, password: string, host: string, port: number) {
  const auth = !!p.user
  sock.write(Buffer.from(auth ? [5, 2, 0, 2] : [5, 1, 0]))
  const hello = await readUntil(sock, exactly(2))
  if (hello[0] !== 5) throw new Error(t('SOCKS5 프록시가 아니에요'))
  if (hello[1] === 2) {
    const u = Buffer.from(p.user, 'utf8')
    const w = Buffer.from(password, 'utf8')
    if (u.length > 255 || w.length > 255) throw new Error(t('프록시 사용자 이름·비밀번호가 너무 길어요'))
    sock.write(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([w.length]), w]))
    const r = await readUntil(sock, exactly(2))
    if (r[1] !== 0) throw new Error(t('프록시 로그인 실패 (사용자 이름·비밀번호 확인)'))
  } else if (hello[1] !== 0) {
    throw new Error(auth ? t('프록시가 이 인증 방식을 받지 않아요') : t('프록시가 로그인을 요구해요 (프록시 사용자를 적어 주세요)'))
  }
  let addr: Buffer
  if (net.isIPv4(host)) addr = Buffer.from([1, ...host.split('.').map(Number)])
  else if (net.isIPv6(host)) {
    const full = new URL(`http://[${host}]/`).hostname.slice(1, -1)
    const parts = full.includes('::') ? expand6(full) : full.split(':')
    addr = Buffer.concat([Buffer.from([4]), Buffer.from(parts.flatMap((h) => { const n = parseInt(h || '0', 16); return [n >> 8, n & 255] }))])
  } else {
    const h = Buffer.from(host, 'utf8')
    if (h.length > 255) throw new Error(t('호스트 이름이 너무 길어요'))
    addr = Buffer.concat([Buffer.from([3, h.length]), h])
  }
  sock.write(Buffer.concat([Buffer.from([5, 1, 0]), addr, Buffer.from([port >> 8, port & 255])]))
  const head = await readUntil(sock, (b) => {
    if (b.length < 5) return -1
    const len = b[3] === 1 ? 4 : b[3] === 4 ? 16 : b[3] === 3 ? 1 + b[4] : 0
    const n = 4 + len + 2
    return b.length >= n ? n : -1
  })
  if (head[1] !== 0) throw new Error(t('프록시가 {host}:{port}에 연결하지 못했어요: {reason}', { host, port, reason: t(SOCKS_ERRORS[head[1]] ?? SOCKS_UNKNOWN) }))
}

function expand6(s: string): string[] {
  const [a, b] = s.split('::')
  const left = a ? a.split(':') : []
  const right = b ? b.split(':') : []
  return [...left, ...Array(8 - left.length - right.length).fill('0'), ...right]
}

async function httpConnect(sock: net.Socket, p: ProxyConfig, password: string, host: string, port: number) {
  const target = net.isIPv6(host) ? `[${host}]:${port}` : `${host}:${port}`
  const auth = p.user ? `Proxy-Authorization: Basic ${Buffer.from(`${p.user}:${password}`, 'utf8').toString('base64')}\r\n` : ''
  sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth}\r\n`)
  const head = await readUntil(sock, (b) => {
    const i = b.indexOf('\r\n\r\n')
    if (i < 0 && b.length > 16_384) return b.length
    return i < 0 ? -1 : i + 4
  })
  const line = head.toString('latin1').split('\r\n')[0]
  const m = /^HTTP\/1\.[01] (\d{3})/.exec(line)
  if (!m) throw new Error(t('HTTP 프록시가 아니에요'))
  if (m[1] === '407') throw new Error(t('프록시 로그인 실패 (사용자 이름·비밀번호 확인)'))
  if (m[1] !== '200') throw new Error(t('프록시가 {host}:{port}에 연결하지 못했어요: {reason}', { host, port, reason: line.slice(9) }))
}

export function proxyConnect(p: ProxyConfig, password: string, host: string, port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: p.host, port: p.port })
    let settled = false
    const fail = (e: Error) => {
      if (settled) return
      settled = true
      sock.destroy()
      reject(e)
    }
    sock.setTimeout(TIMEOUT, () => fail(new Error(t('프록시 응답이 없어요 (시간 초과)'))))
    sock.once('error', (e) => fail(new Error(t('프록시 연결 실패 ({host}:{port}): {error}', { host: p.host, port: p.port, error: errorMessage(e) }))))
    sock.once('connect', () => {
      void (p.type === 'socks5' ? socks5(sock, p, password, host, port) : httpConnect(sock, p, password, host, port)).then(
        () => {
          if (settled) return
          settled = true
          sock.setTimeout(0)
          sock.removeAllListeners('error')
          resolve(sock)
        },
        (e: Error) => fail(e),
      )
    })
  })
}
