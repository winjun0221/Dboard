import { useState } from 'react'
import { KeyRound } from 'lucide-react'
import type { ConnectionConfig, SecretName, SecretsInput } from '../../../shared/types'
import { Dialog, Field } from '../components/Dialog'
import { t, tk } from '../i18n'

const LABEL: Record<string, string> = {
  password: tk('DB 비밀번호'),
  sshPassword: tk('SSH 비밀번호'),
  sshPassphrase: tk('SSH 개인 키 암호'),
  proxyPassword: tk('프록시 비밀번호'),
  sslPassphrase: tk('SSL 키·지갑 암호'),
}

/** 비밀 값 이름 → 화면 글 (경유 서버는 몇 번째·어느 서버인지) */
export function secretLabel(k: SecretName, config?: Pick<ConnectionConfig, 'ssh'> & Partial<Pick<ConnectionConfig, 'driver' | 'mssqlAuth'>>): string {
  const m = /^jump(Password|Passphrase):(.+)$/.exec(k)
  if (k === 'password' && config?.driver === 'mssql') {
    if (config.mssqlAuth === 'entra-sp') return t('클라이언트 비밀')
    if (config.mssqlAuth === 'windows') return t('Windows 비밀번호')
    if (config.mssqlAuth === 'entra-password') return t('Entra ID 비밀번호')
  }
  if (!m) {
    const base = t(LABEL[k] ?? k)
    const h = config?.ssh
    return (k === 'sshPassword' || k === 'sshPassphrase') && h?.jumps?.length ? `${base} (${h.user}@${h.host})` : base
  }
  const jumps = config?.ssh.jumps ?? []
  const i = jumps.findIndex((j) => j.id === m[2])
  const j = jumps[i]
  const where = j ? `${j.user}@${j.host}` : ''
  return m[1] === 'Password' ? t('경유 서버 {n} SSH 비밀번호 ({where})', { n: i + 1, where }) : t('경유 서버 {n} 개인 키 암호 ({where})', { n: i + 1, where })
}

/** 저장하지 않은 비밀번호를 연결할 때 묻는다 (이번 연결에만 쓰고 저장하지 않음) */
export function PasswordDialog({ name, need, config, onClose, onSubmit }: { name: string; need: SecretName[]; config?: Pick<ConnectionConfig, 'ssh'> & Partial<Pick<ConnectionConfig, 'driver' | 'mssqlAuth'>>; onClose: () => void; onSubmit: (v: SecretsInput) => void }) {
  const [v, setV] = useState<SecretsInput>({})
  return (
    <Dialog title={t('{name}에 연결', { name })} icon={KeyRound} width={460} submitLabel={t('연결')} onClose={onClose} onSubmit={() => onSubmit(Object.fromEntries(need.map((k) => [k, v[k] ?? ''])))}>
      <p className="muted small" style={{ margin: '0 0 12px' }}>{t('비밀번호는 이번 연결에만 쓰고 저장하지 않아요.')}</p>
      {need.map((k) => (
        <Field key={k} label={secretLabel(k, config)}>
          <input type="password" autoComplete="off" value={v[k] ?? ''} onChange={(e) => setV({ ...v, [k]: e.target.value })} />
        </Field>
      ))}
    </Dialog>
  )
}
