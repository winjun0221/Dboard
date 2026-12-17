// SQL Server login modes: SQL login, Windows domain account (NTLM), Entra ID (browser, password, service principal, this PC's Azure login)
// Entra tokens are fetched first and handed to tedious as an access token, so browser login avoids tedious's 15s connect timeout; accounts/credentials are remembered while the app runs
import crypto from 'node:crypto'
import http from 'node:http'
import { ClientSecretCredential, DefaultAzureCredential, UsernamePasswordCredential, type TokenCredential } from '@azure/identity'
import { PublicClientApplication, type AuthenticationResult } from '@azure/msal-node'
import type { ConnectionAuthentication } from 'tedious'
import { t } from '../../shared/i18n'
import type { ConnectionConfig } from '../../shared/types'
import { errorMessage } from '../errors'

const SCOPE = 'https://database.windows.net/.default'
/** Public client (Azure CLI) that @azure/identity uses for browser login; pre-authorized for SQL Database tokens */
export const DEFAULT_CLIENT_ID = '04b07795-8ddb-461a-bbee-02f9e1bf7b46'
let loginTimeout = 5 * 60_000

type Opener = (url: string) => Promise<void>
let opener: Opener | null = null
/** Browser opener injected by main.ts (shell.openExternal); drivers don't use Electron */
export function setBrowserOpener(fn: Opener | null, timeoutMs?: number) {
  opener = fn
  if (timeoutMs) loginTimeout = timeoutMs
}

/** Where remembered browser logins are stored (main.ts encrypts them like other secrets); memory only if absent */
export interface TokenVault {
  read(name: string): string | null
  write(name: string, data: string | null): void
  clear(): void
}
let vault: TokenVault | null = null
export function setTokenVault(v: TokenVault | null) {
  vault = v
}

/** Splits domain and user; domain is '' for names like kim@corp.com */
export function splitWindowsUser(user: string): { domain: string; userName: string } {
  const u = user.trim()
  const m = /^([^\\]+)\\(.+)$/.exec(u)
  return m ? { domain: m[1], userName: m[2] } : { domain: '', userName: u }
}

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

const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16)
/** Credentials for password, service principal and this-PC login (they cache tokens and refresh before expiry) */
const creds = new Map<string, TokenCredential>()
/** Browser login: app object per tenant/app (and remember flag); last account and in-flight login per login hint */
interface App {
  pca: PublicClientApplication
  saveAs: string | null
  /** Login hint (lowercase) → homeAccountId of the last account used */
  last: Map<string, string>
  pending: Map<string, Promise<string>>
}
const apps = new Map<string, App>()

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
      // Cannot decrypt (e.g. master password changed): sign in again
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

/** Browser login. Remembers the account (across restarts if remember is set) to get new tokens silently; concurrent connections for one account share a single login window; unattended fails instead of opening one */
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

/** Ends a pending browser login by sending an error response to the redirect_uri in the login URL (msal cannot stop waiting) */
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
