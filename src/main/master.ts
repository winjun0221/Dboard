// 마스터 비밀번호: 저장된 비밀 값(접속 비밀번호 등)을 Windows 암호화(DPAPI) 안에서 한 번 더 AES-256-GCM으로 감싼다.
// 키는 마스터 비밀번호에서 scrypt로 만들고 메모리에만 둔다 → 같은 Windows 계정이라도 비밀번호를 모르면 풀 수 없다.
// 켜져 있으면 앱을 열 때 잠겨 있고(locked), 풀기 전에는 비밀 값을 읽거나 접속하는 요청을 막는다. Electron을 쓰지 않는다 (vitest에서 시험)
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
  /** CHECK를 감싼 것 (비밀번호가 맞는지 볼 때) */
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

/** 비밀 값을 모두 꺼내고 다시 넣을 수 있는 저장소 (Store) */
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

  /** Store가 쓰는 암호화: 마스터가 켜져 있으면 한 겹 더 */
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

  /** 켜기·바꾸기: 지금 비밀 값을 모두 풀어 새 키로 다시 감싼다 (켜져 있으면 old가 맞아야) */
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

  /** 끄기: 비밀 값을 Windows 암호화만으로 다시 감싼다 */
  disable(vault: SecretVault, password: string) {
    if (!this.enabled()) return
    if (!this.unlock(password)) throw new Error(t('마스터 비밀번호가 맞지 않아요'))
    const plain = vault.exportSecrets()
    fs.rmSync(this.file, { force: true })
    this.key = null
    vault.importSecrets(plain)
  }

  /** 잊었을 때: 저장된 비밀 값을 모두 지우고 마스터 비밀번호도 끈다 */
  reset(vault: SecretVault) {
    vault.clearSecrets()
    fs.rmSync(this.file, { force: true })
    this.key = null
  }
}
