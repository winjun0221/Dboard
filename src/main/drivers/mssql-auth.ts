// SQL Server 로그인 방식: SQL 로그인 · Windows 도메인 계정(NTLM) · Entra ID(브라우저·비밀번호·서비스 주체·이 PC의 Azure 로그인).
// Entra ID는 토큰을 먼저 받아 tedious에 access token으로 넘긴다 — 브라우저 로그인이 tedious의 연결 시간 제한(15초)에 걸리지 않고,
// 받은 계정·자격 증명을 앱이 켜져 있는 동안 기억해 새 연결(편집기 탭마다)에서 다시 묻지 않는다.
import crypto from 'node:crypto'
import http from 'node:http'
import { ClientSecretCredential, DefaultAzureCredential, UsernamePasswordCredential, type TokenCredential } from '@azure/identity'
import { PublicClientApplication, type AuthenticationResult } from '@azure/msal-node'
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

/** 브라우저 로그인을 기억해 둘 곳 (main.ts가 비밀 값과 같은 암호화로 앱 데이터에 저장) — 없으면 메모리에만 */
export interface TokenVault {
  read(name: string): string | null
  /** null = 지우기 */
  write(name: string, data: string | null): void
  /** 저장한 것 모두 지우기 */
  clear(): void
}
let vault: TokenVault | null = null
export function setTokenVault(v: TokenVault | null) {
  vault = v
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
/** 브라우저 로그인: 테넌트·앱(·기억 여부)별 앱 객체, 로그인 힌트별 마지막 계정과 진행 중인 로그인 */
interface App {
  pca: PublicClientApplication
  /** 기억하면 저장 이름 (없으면 메모리에만) */
  saveAs: string | null
  /** 로그인 힌트(소문자) → 마지막으로 쓴 계정 homeAccountId */
  last: Map<string, string>
  pending: Map<string, Promise<string>>
}
const apps = new Map<string, App>()

/** 기억한 브라우저 로그인을 모두 잊는다 (메모리·저장한 파일) */
export function forgetEntraLogins() {
  apps.clear()
  vault?.clear()
}

function appFor(tenant: string, clientId: string, remember: boolean): App {
  const key = [tenant, clientId, remember ? 'keep' : 'mem'].join('|')
  let a = apps.get(key)
  if (a) return a
  a = { pca: new PublicClientApplication({ auth: { clientId, authority: `https://login.microsoftonline.com/${tenant}` } }), saveAs: remember && vault ? 'entra-' + hash(tenant + '|' + clientId) : null, last: new Map(), pending: new Map() }
  if (a.saveAs) {
    try {
      const saved = JSON.parse(vault!.read(a.saveAs) ?? 'null') as { cache?: string; last?: Record<string, string> } | null
      if (saved?.cache) a.pca.getTokenCache().deserialize(saved.cache)
      for (const [k, v] of Object.entries(saved?.last ?? {})) a.last.set(k, v)
    } catch {
      // 풀 수 없으면(마스터 비밀번호를 바꿈 등) 다시 로그인
    }
  }
  apps.set(key, a)
  return a
}

function remember(a: App, hintKey: string, r: AuthenticationResult) {
  if (r.account) a.last.set(hintKey, r.account.homeAccountId)
  if (!a.saveAs || !vault) return
  try {
    vault.write(a.saveAs, JSON.stringify({ cache: a.pca.getTokenCache().serialize(), last: Object.fromEntries(a.last) }))
  } catch {
    // 저장하지 못해도 이번 연결은 그대로
  }
}

async function entraToken(c: ConnectionConfig, password: string, unattended: boolean): Promise<string> {
  const auth = c.mssqlAuth
  const tenant = c.entra?.tenant ?? ''
  const clientId = c.entra?.clientId ?? ''
  if (auth === 'entra-interactive') return interactiveToken(tenant || 'organizations', clientId || DEFAULT_CLIENT_ID, c.user.trim(), unattended, c.savePassword !== false)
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

/**
 * 브라우저 로그인. 받은 계정은 기억해(remember면 앱을 다시 켜도) 조용히 새 토큰을 받고,
 * 같은 계정으로 동시에 여러 연결이 와도 로그인 창은 하나. unattended면 창을 띄우지 않고 실패
 */
function interactiveToken(tenant: string, clientId: string, hint: string, unattended: boolean, keep: boolean): Promise<string> {
  const a = appFor(tenant, clientId, keep)
  const hintKey = hint.toLowerCase()
  const running = a.pending.get(hintKey)
  if (running) return running
  const p = (async () => {
    const accounts = await a.pca.getTokenCache().getAllAccounts()
    const account = hint
      ? accounts.find((x) => x.username.toLowerCase() === hintKey)
      : (accounts.find((x) => x.homeAccountId === a.last.get(hintKey)) ?? (accounts.length === 1 ? accounts[0] : undefined))
    if (account) {
      try {
        const r = await a.pca.acquireTokenSilent({ account, scopes: [SCOPE] })
        if (r?.accessToken) {
          remember(a, hintKey, r)
          return r.accessToken
        }
      } catch {
        // 새로 받을 수 없으면(만료·취소) 다시 로그인
      }
    }
    if (unattended) throw new Error(t('브라우저 로그인이 필요해요. 예약 실행은 로그인 창을 띄우지 않으니, 앱에서 이 접속에 한 번 연결해 로그인해 두세요.'))
    const r = await loginInBrowser(a.pca, hint)
    remember(a, hintKey, r)
    return r.accessToken
  })().finally(() => a.pending.delete(hintKey))
  a.pending.set(hintKey, p)
  return p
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
