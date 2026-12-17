// Master password: wraps saved secrets (connection passwords etc.) in AES-256-GCM on top of Windows encryption (DPAPI).
// The key is derived from the master password with scrypt and kept only in memory, so even the same Windows account can't decrypt without it.
// When enabled the app starts locked, and requests that read secrets or connect are blocked until unlocked. No Electron (tested with vitest)
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { t } from '../shared/i18n'
import type { Crypto } from './store'

const PREFIX = 'm1:'
const CHECK = 'dboard-master-ok'

interface MasterFile {
  version: 1
  salt: string
  /** Encrypted CHECK value (to verify the password) */
  check: string
}

function derive(password: string, salt: Buffer): Buffer {
  return crypto.scryptSync(password.normalize('NFC'), salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 })
}

function seal(key: Buffer, plain: string): string {
  const iv = crypto.randomBytes(12)
  const c = crypto.createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([c.update(plain, 'utf8'), c.final()])
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64')
}

function open(key: Buffer, sealed: string): string {
  const b = Buffer.from(sealed, 'base64')
  const d = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(0, 12))
  d.setAuthTag(b.subarray(12, 28))
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8')
}

/** Store that can export all secrets and re-import them */
export interface SecretVault {
  exportSecrets(): Record<string, Record<string, string>>
  importSecrets(all: Record<string, Record<string, string>>): void
  clearSecrets(): void
}

export class MasterLock {
  private key: Buffer | null = null
  private file: string

  constructor(dir: string, private base: Crypto) {
    this.file = path.join(dir, 'master.json')
  }

  private read(): MasterFile | null {
    try {
      const v = JSON.parse(fs.readFileSync(this.file, 'utf8')) as MasterFile
      return v && v.salt && v.check ? v : null
    } catch {
      return null
    }
  }

  enabled(): boolean {
    return !!this.read()
  }

  locked(): boolean {
    return this.enabled() && !this.key
  }

  /** Encryption used by Store: one extra layer when the master is enabled */
  readonly crypto: Crypto = {
    available: () => this.base.available(),
    encrypt: (plain) => {
      if (this.enabled()) {
        if (!this.key) throw new Error(t('마스터 비밀번호로 잠겨 있어요. 먼저 풀어 주세요.'))
        return this.base.encrypt(PREFIX + seal(this.key, plain))
      }
      return this.base.encrypt(plain)
    },
    decrypt: (cipher) => {
      const inner = this.base.decrypt(cipher)
      if (!inner.startsWith(PREFIX)) return inner
      if (!this.key) throw new Error(t('마스터 비밀번호로 잠겨 있어요. 먼저 풀어 주세요.'))
      return open(this.key, inner.slice(PREFIX.length))
    },
  }

  unlock(password: string): boolean {
    const f = this.read()
    if (!f) return true
    const key = derive(password, Buffer.from(f.salt, 'base64'))
    try {
      if (open(key, f.check) !== CHECK) return false
    } catch {
      return false
    }
    this.key = key
    return true
  }

  lock() {
    this.key = null
  }

  /** Enable/change: decrypt all current secrets and re-wrap with the new key (old must match if already enabled) */
  setPassword(vault: SecretVault, password: string, old?: string) {
    if (password.length < 4) throw new Error(t('마스터 비밀번호는 4자 이상이어야 해요'))
    if (this.enabled() && !this.unlock(old ?? '')) throw new Error(t('지금 마스터 비밀번호가 맞지 않아요'))
    const plain = vault.exportSecrets()
    const salt = crypto.randomBytes(16)
    const key = derive(password, salt)
    const f: MasterFile = { version: 1, salt: salt.toString('base64'), check: seal(key, CHECK) }
    this.key = key
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    fs.writeFileSync(this.file + '.tmp', JSON.stringify(f, null, 2))
    fs.renameSync(this.file + '.tmp', this.file)
    vault.importSecrets(plain)
  }

  /** Disable: re-wrap secrets with Windows encryption only */
  disable(vault: SecretVault, password: string) {
    if (!this.enabled()) return
    if (!this.unlock(password)) throw new Error(t('마스터 비밀번호가 맞지 않아요'))
    const plain = vault.exportSecrets()
    fs.rmSync(this.file, { force: true })
    this.key = null
    vault.importSecrets(plain)
  }

  /** Forgotten password: delete all saved secrets and turn the master password off */
  reset(vault: SecretVault) {
    vault.clearSecrets()
    fs.rmSync(this.file, { force: true })
    this.key = null
  }
}
