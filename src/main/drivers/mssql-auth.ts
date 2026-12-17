// SQL Server 로그인 방식: SQL 로그인 · Windows 도메인 계정(NTLM) · Entra ID(브라우저·비밀번호·서비스 주체·이 PC의 Azure 로그인).
// Entra ID는 토큰을 먼저 받아 tedious에 access token으로 넘긴다 — 브라우저 로그인이 tedious의 연결 시간 제한(15초)에 걸리지 않고,
// 받은 계정·자격 증명을 앱이 켜져 있는 동안 기억해 새 연결(편집기 탭마다)에서 다시 묻지 않는다.
import crypto from 'node:crypto'
import http from 'node:http'
import { ClientSecretCredential, DefaultAzureCredential, UsernamePasswordCredential, type TokenCredential } from '@azure/identity'
import { PublicClientApplication, type AccountInfo, type AuthenticationResult } from '@azure/msal-node'
import type { ConnectionAuthentication } from 'tedious'
import { t } from '../../shared/i18n'
import type { ConnectionConfig } from '../../shared/types'
import { errorMessage } from '../errors'

/** Azure SQL Database·Managed Instance·Fabric 토큰 범위 */
const SCOPE = 'https://database.windows.net/.default'
/** @azure/identity가 브라우저 로그인에 기본으로 쓰는 공개 앱(Azure CLI) — SQL Database 토큰을 받도록 미리 허락돼 있다 */
export const DEFAULT_CLIENT_ID = '04b07795-8ddb-461a-bbee-02f9e1bf7b46'
/** 브라우저 로그인을 기다리는 시간 */
let loginTimeout = 5 * 60_000

type Opener = (url: string) => Promise<void>
let opener: Opener | null = null
/** 브라우저 여는 함수 (main.ts가 shell.openExternal을 넣는다 — 드라이버는 Electron을 쓰지 않는다) */
export function setBrowserOpener(fn: Opener | null, timeoutMs?: number) {
  opener = fn
  if (timeoutMs) loginTimeout = timeoutMs
}

/** 도메인\이름 → { domain, userName }. kim@corp.com처럼 도메인이 없으면 domain = '' */
export function splitWindowsUser(user: string): { domain: string; userName: string } {
  const u = user.trim()
  const m = /^([^\\]+)\\(.+)$/.exec(u)
  return m ? { domain: m[1], userName: m[2] } : { domain: '', userName: u }
}

/** tedious에 넘길 로그인 정보 */
export async function mssqlAuthentication(c: ConnectionConfig, password: string, unattended = false): Promise<ConnectionAuthentication> {
  const auth = c.mssqlAuth ?? 'sql'
  if (auth === 'sql') return { type: 'default', options: { userName: c.user, password } }
  if (auth === 'windows') return { type: 'ntlm', options: { ...splitWindowsUser(c.user), password } }
  let token: string
  try {
    token = await entraToken(c, password, unattended)
  } catch (e) {
    throw new Error(t('Entra ID 로그인에 실패했어요') + '\n' + errorMessage(e))
  }
  return { type: 'azure-active-directory-access-token', options: { token } }
}

// ───────── Entra ID ─────────

const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16)
/** 비밀번호·서비스 주체·이 PC 로그인 자격 증명 (자격 증명이 토큰을 기억했다가 만료 전에 새로 받는다) */
const creds = new Map<string, TokenCredential>()
/** 브라우저 로그인: 테넌트·앱·로그인 힌트별 앱 객체와 로그인한 계정 */
const apps = new Map<string, { pca: PublicClientApplication; account: AccountInfo | null; pending: Promise<string> | null }>()

async function entraToken(c: ConnectionConfig, password: string, unattended: boolean): Promise<string> {
  const auth = c.mssqlAuth
  const tenant = c.entra?.tenant ?? ''
  const clientId = c.entra?.clientId ?? ''
  if (auth === 'entra-interactive') return interactiveToken(tenant || 'organizations', clientId || DEFAULT_CLIENT_ID, c.user.trim(), unattended)
  const key = [auth, tenant, clientId, c.user.trim().toLowerCase(), hash(password)].join('|')
  let cred = creds.get(key)
  if (!cred) {
    if (auth === 'entra-password') cred = new UsernamePasswordCredential(tenant || 'organizations', clientId || DEFAULT_CLIENT_ID, c.user.trim(), password)
    else if (auth === 'entra-sp') cred = new ClientSecretCredential(tenant, clientId, password)
    else cred = new DefaultAzureCredential({ ...(tenant ? { tenantId: tenant } : {}), ...(clientId ? { managedIdentityClientId: clientId } : {}) })
    creds.set(key, cred)
  }
  const tok = await cred.getToken(SCOPE)
  if (!tok?.token) throw new Error(t('토큰을 받지 못했어요'))
  return tok.token
}

/** 브라우저 로그인. 같은 계정은 앱이 켜져 있는 동안 기억(조용히 새 토큰), 동시에 여러 연결이 와도 로그인 창은 하나. unattended면 창을 띄우지 않고 실패 */
function interactiveToken(tenant: string, clientId: string, hint: string, unattended: boolean): Promise<string> {
  const key = [tenant, clientId, hint.toLowerCase()].join('|')
  let e = apps.get(key)
  if (!e) {
    e = { pca: new PublicClientApplication({ auth: { clientId, authority: `https://login.microsoftonline.com/${tenant}` } }), account: null, pending: null }
    apps.set(key, e)
  }
  if (e.pending) return e.pending
  const entry = e
  entry.pending = (async () => {
    let account = entry.account
    if (!account && hint) account = (await entry.pca.getTokenCache().getAllAccounts()).find((a) => a.username.toLowerCase() === hint.toLowerCase()) ?? null
    if (account) {
      try {
        const r = await entry.pca.acquireTokenSilent({ account, scopes: [SCOPE] })
        if (r?.accessToken) return r.accessToken
      } catch {
        // 새로 받을 수 없으면(만료·취소) 다시 로그인
      }
    }
    if (unattended) throw new Error(t('브라우저 로그인이 필요해요. 예약 실행은 로그인 창을 띄우지 않으니, 앱에서 이 접속에 한 번 연결해 로그인해 두세요.'))
    const r = await loginInBrowser(entry.pca, hint)
    entry.account = r.account
    return r.accessToken
  })().finally(() => {
    entry.pending = null
  })
  return entry.pending
}

const page = (text: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>DBoard</title></head><body style="font:15px system-ui,sans-serif;margin:48px;color:#333">${text.replace(/[<>&]/g, (ch) => `&#${ch.charCodeAt(0)};`)}</body></html>`

async function loginInBrowser(pca: PublicClientApplication, hint: string): Promise<AuthenticationResult> {
  const open = opener
  if (!open) throw new Error(t('브라우저를 열 수 없어요'))
  let loginUrl = ''
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    if (loginUrl) void cancelBrowserLogin(loginUrl, 'timeout')
  }, loginTimeout)
  try {
    return await pca.acquireTokenInteractive({
      scopes: [SCOPE],
      ...(hint ? { loginHint: hint } : { prompt: 'select_account' }),
      successTemplate: page(t('로그인했어요. 이 창을 닫고 DBoard로 돌아가세요.')),
      errorTemplate: page(t('로그인하지 못했어요. DBoard에서 다시 시도해 주세요.')),
      openBrowser: async (url) => {
        loginUrl = url
        await open(url)
      },
    })
  } catch (e) {
    if (timedOut) throw new Error(t('{min}분 안에 브라우저 로그인을 마치지 않아 그만뒀어요', { min: Math.round(loginTimeout / 60_000) }))
    throw e
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 기다리는 브라우저 로그인을 끝낸다: 로그인 주소의 redirect_uri(이 PC에서 기다리는 주소)에 오류 응답을 보낸다.
 * (msal은 기다리기를 멈추는 방법이 없어서, 로그인 페이지가 보낼 응답을 대신 보낸다)
 */
export function cancelBrowserLogin(loginUrl: string, error = 'access_denied'): Promise<void> {
  const q = new URL(loginUrl).searchParams
  const redirect = new URL(q.get('redirect_uri') ?? '')
  const body = new URLSearchParams({ state: q.get('state') ?? '', error, error_description: 'DBoard' }).toString()
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: Number(redirect.port), path: '/', method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(body) } }, (res) => {
      res.resume()
      res.on('end', () => resolve())
    })
    req.on('error', () => resolve())
    req.end(body)
  })
}
