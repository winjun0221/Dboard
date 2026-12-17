// SQL Server 로그인 방식: 설정 검사·비밀 값·tedious에 넘기는 값, Entra ID 브라우저 로그인(로그인 주소·한 번만 열기·취소·시간 초과)
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cancelBrowserLogin, DEFAULT_CLIENT_ID, forgetEntraLogins, mssqlAuthentication, setBrowserOpener, setTokenVault, splitWindowsUser } from '../src/main/drivers/mssql-auth'
import { checkConfig, validateForConnect } from '../src/main/guard'
import { Store } from '../src/main/store'
import { needsPassword, newConnection, type ConnectionConfig, type MssqlAuth } from '../src/shared/types'
import { Connection } from 'tedious'
import { startSspi, takeSspiToken, useSspi } from '../src/main/drivers/sspi'
import { TYPE } from 'tedious/lib/packet'

const fakeCrypto = {
  available: () => true,
  encrypt: (s: string) => 'enc:' + Buffer.from(s).toString('base64'),
  decrypt: (s: string) => Buffer.from(s.slice(4), 'base64').toString(),
}
const mssql = (auth: MssqlAuth, over: Partial<ConnectionConfig> = {}): ConnectionConfig => ({ ...newConnection('mssql'), host: 'db.example.com', mssqlAuth: auth, entra: { tenant: '', clientId: '' }, ...over })

// Microsoft 로그인 서버에 닿을 때만 (브라우저 로그인 주소를 만들려면 테넌트 정보를 받아야 함)
const online = await fetch('https://login.microsoftonline.com/organizations/v2.0/.well-known/openid-configuration', { signal: AbortSignal.timeout(5000) }).then((r) => r.ok, () => false)

describe('SQL Server login methods', () => {
  afterEach(() => setBrowserOpener(null, 5 * 60_000))

  it('builds tedious login for SQL and Windows accounts', async () => {
    expect(await mssqlAuthentication(mssql('sql', { user: 'sa' }), 'pw')).toEqual({ type: 'default', options: { userName: 'sa', password: 'pw' } })
    expect(await mssqlAuthentication(mssql('windows', { user: 'CORP\\kim' }), 'pw')).toEqual({ type: 'ntlm', options: { domain: 'CORP', userName: 'kim', password: 'pw' } })
    expect(splitWindowsUser(' kim@corp.com ')).toEqual({ domain: '', userName: 'kim@corp.com' })
    // 예전 접속 정보(방식 없음)는 SQL 로그인
    const old = { ...newConnection('mssql'), user: 'sa' } as ConnectionConfig
    delete old.mssqlAuth
    expect((await mssqlAuthentication(old, 'pw')).type).toBe('default')
  })

  it('checks settings', () => {
    const old = { ...newConnection('mssql'), host: 'h' } as Partial<ConnectionConfig>
    delete old.mssqlAuth
    delete old.entra
    expect(checkConfig(old).mssqlAuth).toBe('sql')
    expect(checkConfig({ ...mssql('entra-interactive'), entra: { tenant: 'contoso.onmicrosoft.com', clientId: '' } }).entra).toEqual({ tenant: 'contoso.onmicrosoft.com', clientId: '' })
    expect(() => checkConfig(mssql('entra-interactive', { entra: { tenant: 'a/b?x=1', clientId: '' } }))).toThrow(/테넌트/)
    expect(() => checkConfig(mssql('entra-sp', { entra: { tenant: 't', clientId: 'not-a-guid' } }))).toThrow(/GUID/)
    expect(() => checkConfig({ ...mssql('sql'), mssqlAuth: 'kerberos' })).toThrow()
    // 다른 DB는 늘 sql
    expect(checkConfig({ ...newConnection('postgres'), mssqlAuth: 'windows' }).mssqlAuth).toBe('sql')

    expect(() => validateForConnect(mssql('windows', { user: 'kim' }))).toThrow(/도메인/)
    validateForConnect(mssql('windows', { user: 'CORP\\kim' }))
    validateForConnect(mssql('windows', { user: 'kim@corp.com' }))
    expect(() => validateForConnect(mssql('entra-password', { user: '' }))).toThrow(/이메일/)
    expect(() => validateForConnect(mssql('entra-sp', { entra: { tenant: 't', clientId: '' } }))).toThrow(/서비스 주체/)
    validateForConnect(mssql('entra-sp', { entra: { tenant: 't', clientId: DEFAULT_CLIENT_ID } }))
    validateForConnect(mssql('entra-interactive', { user: '' }))
    validateForConnect(mssql('entra-default', { user: '' }))
  })

  it('asks for and keeps a password only when the method uses one', () => {
    expect(needsPassword(mssql('sql'))).toBe(true)
    expect(needsPassword(mssql('windows'))).toBe(true)
    expect(needsPassword(mssql('entra-password'))).toBe(true)
    expect(needsPassword(mssql('entra-sp'))).toBe(true)
    expect(needsPassword(mssql('entra-interactive'))).toBe(false)
    expect(needsPassword(mssql('entra-default'))).toBe(false)
    expect(needsPassword({ ...newConnection('postgres'), mssqlAuth: 'entra-default' })).toBe(true)
    expect(needsPassword(newConnection('sqlite'))).toBe(false)

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dboard-auth-'))
    try {
      const store = new Store(dir, fakeCrypto)
      const info = store.save({ ...mssql('sql'), id: '' }, { password: 'secret' })
      expect(info.saved.password).toBe(true)
      // 브라우저 로그인으로 바꾸면 저장된 비밀번호는 지운다
      const next = store.save({ ...mssql('entra-interactive'), id: info.id }, {})
      expect(next.saved.password).toBeFalsy()
      expect(store.secrets(info.id).password).toBeUndefined()
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(!online)('browser login opens Microsoft sign-in once and can be cancelled', { timeout: 60_000 }, async () => {
    const urls: string[] = []
    setBrowserOpener(async (url) => void urls.push(url))
    const c = mssql('entra-interactive', { user: 'kim@contoso.com' })
    // 같은 계정으로 동시에 두 연결 → 로그인 창은 하나
    const both = Promise.allSettled([mssqlAuthentication(c, ''), mssqlAuthentication(c, '')])
    await vi.waitFor(() => expect(urls).toHaveLength(1), { timeout: 30_000 })
    const u = new URL(urls[0])
    expect(u.host).toBe('login.microsoftonline.com')
    expect(u.pathname).toBe('/organizations/oauth2/v2.0/authorize')
    expect(u.searchParams.get('client_id')).toBe(DEFAULT_CLIENT_ID)
    expect(u.searchParams.get('scope')).toContain('https://database.windows.net/.default')
    expect(u.searchParams.get('login_hint')).toBe('kim@contoso.com')
    expect(u.searchParams.get('code_challenge_method')).toBe('S256')
    const redirect = new URL(u.searchParams.get('redirect_uri')!)
    expect(redirect.hostname).toBe('localhost')
    // 사용자가 로그인 페이지에서 취소한 것처럼
    await cancelBrowserLogin(urls[0])
    const [a, b] = await both
    expect(a.status === 'rejected' && String(a.reason.message)).toMatch(/^Entra ID[^\n]*\n[\s\S]*access_denied/)
    expect(b.status === 'rejected' && String(b.reason.message)).toMatch(/access_denied/)
    expect(urls).toHaveLength(1)
    // 기다리던 이 PC 주소는 닫혔다
    await expect(fetch(`http://127.0.0.1:${redirect.port}/`, { signal: AbortSignal.timeout(3000) })).rejects.toThrow()
  })

  it.skipIf(!online)('browser login gives up when not finished in time', { timeout: 60_000 }, async () => {
    const urls: string[] = []
    setBrowserOpener(async (url) => void urls.push(url), 1500)
    const c = mssql('entra-interactive', { user: '', entra: { tenant: 'contoso.onmicrosoft.com', clientId: '' } })
    await expect(mssqlAuthentication(c, '')).rejects.toThrow(/브라우저 로그인을 마치지 않아/)
    const u = new URL(urls[0])
    expect(u.pathname).toBe('/contoso.onmicrosoft.com/oauth2/v2.0/authorize')
    // 계정 힌트가 없으면 계정 고르기
    expect(u.searchParams.get('prompt')).toBe('select_account')
  })

  it.skipIf(!online)('service principal errors come back readable', { timeout: 60_000 }, async () => {
    const c = mssql('entra-sp', { user: '', entra: { tenant: '00000000-0000-0000-0000-000000000000', clientId: DEFAULT_CLIENT_ID } })
    const e = await mssqlAuthentication(c, 'not-a-secret').then(() => null, (x: Error) => x)
    expect(e?.message).toMatch(/^Entra ID[^\n]*\n/)
    expect(e?.message).toMatch(/AADSTS\d+/)
  })

  it('scheduled runs never open a sign-in window', async () => {
    const urls: string[] = []
    setBrowserOpener(async (url) => void urls.push(url))
    const c = mssql('entra-interactive', { user: 'sched@example.com' })
    await expect(mssqlAuthentication(c, '', true)).rejects.toThrow(/예약 실행은 로그인 창을 띄우지 않으니/)
    expect(urls).toHaveLength(0)
  })

  it('remembers browser sign-in across restarts only when asked', async () => {
    // msal이 저장하는 모양 그대로: 계정 하나 + 아직 유효한 SQL 토큰
    const uid = '11111111-1111-1111-1111-111111111111'
    const tid = '22222222-2222-2222-2222-222222222222'
    const home = `${uid}.${tid}`
    const env = 'login.microsoftonline.com'
    const now = Math.floor(Date.now() / 1000)
    const cache = {
      Account: { [`${home}-${env}-${tid}`]: { home_account_id: home, environment: env, realm: tid, local_account_id: uid, username: 'Keep@Contoso.com', authority_type: 'MSSTS', name: 'Keep' } },
      // 계정 이름은 ID 토큰(서명은 보지 않음)에서 읽는다
      IdToken: { [`${home}-${env}-idtoken-${DEFAULT_CLIENT_ID}-${tid}-`]: { home_account_id: home, environment: env, credential_type: 'IdToken', client_id: DEFAULT_CLIENT_ID, realm: tid, secret: ['{"alg":"none","typ":"JWT"}', JSON.stringify({ ver: '2.0', oid: uid, tid, name: 'Keep', preferred_username: 'Keep@Contoso.com' }), ''].map((x) => Buffer.from(x).toString('base64url')).join('.') } },
      RefreshToken: {}, AppMetadata: {},
      AccessToken: { [`${home}-${env}-accesstoken-${DEFAULT_CLIENT_ID}-${tid}-https://database.windows.net/.default`]: { home_account_id: home, environment: env, credential_type: 'AccessToken', client_id: DEFAULT_CLIENT_ID, secret: 'remembered-token', realm: tid, target: 'https://database.windows.net/.default', cached_at: String(now), expires_on: String(now + 3600), extended_expires_on: String(now + 7200), token_type: 'Bearer' } },
    }
    const files = new Map<string, string>()
    const writes: string[] = []
    setTokenVault({ read: (n) => files.get(n) ?? null, write: (n, d) => { writes.push(n); if (d === null) files.delete(n); else files.set(n, d) }, clear: () => files.clear() })
    const urls: string[] = []
    try {
      forgetEntraLogins()
      setBrowserOpener(async (url) => void urls.push(url))
      // 앱을 다시 켠 것처럼: 저장된 것만 있고 메모리는 비었음
      files.set('*', JSON.stringify({ cache: JSON.stringify(cache), last: {} }))
      const read = (n: string) => files.get(n) ?? files.get('*') ?? null
      setTokenVault({ read, write: (n, d) => { writes.push(n); if (d === null) files.delete(n); else files.set(n, d) }, clear: () => files.clear() })
      const keep = mssql('entra-interactive', { user: 'keep@contoso.com', savePassword: true })
      const a = await mssqlAuthentication(keep, '', true)
      expect(a).toEqual({ type: 'azure-active-directory-access-token', options: { token: 'remembered-token' } })
      expect(urls).toHaveLength(0)
      // 다시 저장하면서 이 힌트의 마지막 계정을 적어 둔다
      const name = writes.at(-1)!
      expect(name).toMatch(/^entra-[0-9a-f]{16}$/)
      expect(JSON.parse(files.get(name)!).last).toEqual({ 'keep@contoso.com': home })
      // 계정을 안 적은 접속도 기억한 계정이 하나면 그것을 쓴다
      expect((await mssqlAuthentication(mssql('entra-interactive', { user: '', savePassword: true }), '', true)).type).toBe('azure-active-directory-access-token')

      // "로그인 기억"을 끈 접속은 저장한 것을 읽지도 쓰지도 않는다
      const before = writes.length
      await expect(mssqlAuthentication(mssql('entra-interactive', { user: 'keep@contoso.com', savePassword: false }), '', true)).rejects.toThrow(/브라우저 로그인이 필요해요/)
      expect(writes.length).toBe(before)

      // 기억한 로그인 지우기
      forgetEntraLogins()
      expect(files.size).toBe(0)
      await expect(mssqlAuthentication(keep, '', true)).rejects.toThrow(/브라우저 로그인이 필요해요/)
    } finally {
      setTokenVault(null)
      forgetEntraLogins()
    }
  })

  it.skipIf(process.platform !== 'win32')('Windows authentication: Windows makes the first token and LOGIN7 carries it', async () => {
    const login = await startSspi('MSSQLSvc/localhost:1433')
    // Negotiate: SPNEGO(0x60…) 안에 Kerberos 또는 NTLM 협상 메시지
    expect(login.first.length).toBeGreaterThan(20)
    expect(login.first[0] === 0x60 || login.first.includes(Buffer.from('NTLMSSP\0'))).toBe(true)

    // tedious LOGIN7에 Windows 토큰이 들어가고(NTLM 협상 메시지 대신), 다른 연결의 NTLM은 그대로
    const sent: Buffer[] = []
    const mk = () => new Connection({ server: '127.0.0.1', authentication: { type: 'ntlm', options: { userName: '', password: '', domain: '' } }, options: { port: 1 } })
    const a = mk()
    useSspi(a, { first: Buffer.from('DBOARD-SSPI-TOKEN'), step: async () => Buffer.alloc(0) })
    const plain = mk()
    for (const conn of [a, plain]) {
      const x = conn as unknown as { messageIo: unknown; sendLogin7Packet(): void }
      x.messageIo = { sendMessage: (_type: number, data: Buffer) => void sent.push(data) }
      x.sendLogin7Packet()
    }
    expect(sent[0].includes(Buffer.from('DBOARD-SSPI-TOKEN'))).toBe(true)
    expect(sent[0].includes(Buffer.from('NTLMSSP'))).toBe(false)
    expect(sent[1].includes(Buffer.from('NTLMSSP'))).toBe(true)
    expect(sent[1].includes(Buffer.from('DBOARD-SSPI-TOKEN'))).toBe(false)
  })

  it('Windows authentication answers the server challenge and finishes on LOGINACK', async () => {
    const sspiToken = (b: Buffer) => Buffer.concat([Buffer.from([0xed, b.length & 0xff, b.length >> 8]), b])
    const loginAck = () => {
      const name = Buffer.from('Microsoft SQL Server', 'ucs2')
      const body = Buffer.concat([Buffer.from([1]), Buffer.from([0x74, 0, 0, 4]), Buffer.from([name.length / 2]), name, Buffer.from([16, 0, 0, 1])])
      return Buffer.concat([Buffer.from([0xad, body.length & 0xff, body.length >> 8]), body])
    }
    const challenge = Buffer.concat([Buffer.from('NTLMSSP\0'), Buffer.alloc(120, 7)])
    const steps: Buffer[] = []
    const conn = new Connection({ server: '127.0.0.1', authentication: { type: 'ntlm', options: { userName: '', password: '', domain: '' } }, options: { port: 1 } })
    useSspi(conn, { first: Buffer.from('T1'), step: async (ch) => (steps.push(Buffer.from(ch)), Buffer.from('T2')) })
    // 서버: 도전(SSPI) → 응답을 받으면 짧은 마무리 SSPI 토큰 + LOGINACK (tedious가 NTLM 모양으로 읽으면 실패하는 짧은 토큰)
    const replies = [[sspiToken(challenge)], [Buffer.concat([sspiToken(Buffer.from([0xa1, 7, 0x30, 5, 0xa0, 3, 0x0a, 1, 0])), loginAck()])]]
    const sent: [number, Buffer][] = []
    const x = conn as unknown as { messageIo: unknown; performSentLogin7WithNTLMLogin(signal: AbortSignal): Promise<unknown> }
    x.messageIo = { readMessage: async () => replies.shift(), sendMessage: (type: number, data: Buffer) => void sent.push([type, data]) }
    await x.performSentLogin7WithNTLMLogin(new AbortController().signal)
    expect(steps).toEqual([challenge])
    expect(sent).toEqual([[TYPE.NTLMAUTH_PKT, Buffer.from('T2')]])
    expect(replies).toHaveLength(0)
  })

  it('takes the SSPI token off the front of a server reply', () => {
    const body = Buffer.from([0xad, 1, 2, 3])
    const r = takeSspiToken(Buffer.concat([Buffer.from([0xed, 3, 0, 9, 8, 7]), body]))
    expect([...r.token!]).toEqual([9, 8, 7])
    expect(r.rest.equals(body)).toBe(true)
    expect(takeSspiToken(body)).toEqual({ token: null, rest: body })
  })

  it('Windows authentication asks for no user or password', () => {
    expect(needsPassword(mssql('integrated'))).toBe(false)
    validateForConnect(mssql('integrated', { user: '' }))
  })

  it('browser login needs a way to open the browser', async () => {
    setBrowserOpener(null)
    await expect(mssqlAuthentication(mssql('entra-interactive', { user: 'nobody@example.com', entra: { tenant: 'example.com', clientId: '' } }), '')).rejects.toThrow(online ? /브라우저를 열 수 없어요/ : /Entra ID/)
  })
})
