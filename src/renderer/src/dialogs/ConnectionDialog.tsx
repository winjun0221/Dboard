// 접속 정보 만들기·고치기: 종류 고르기 → 일반(호스트·사용자·비밀번호·SSL) / SSH 터널 → 연결 시험 → 저장
import { useState, type MouseEvent as ReactMouseEvent } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ArrowDown, ArrowUp, FileInput, FileSpreadsheet, CircleCheck, CircleAlert, FilePlus2, FolderOpen, HardDriveDownload, LoaderCircle, Plug, Plus, ShieldCheck, Trash2 } from 'lucide-react'
import { DEFAULT_PORTS, DRIVER_KINDS, isEntraAuth, isFileDriver, MAX_SSH_JUMPS, MSSQL_AUTHS, needsPassword, usesDuckdb, newConnection, type ConnectionConfig, type MssqlAuth, type ConnectionInfo, type DriverKind, type ProxyConfig, type SecretsInput, type SshHop, type SshJump, type SslFiles, type SslMode } from '../../../shared/types'
import { EngineDialog, ensureDuckdbEngine } from './EngineDialog'
import { Check, Dialog, Field, Tabs } from '../components/Dialog'
import { DriverBadge } from '../components/DriverBadge'
import { api, errorText } from '../api'
import { DRIVER_LABEL } from '../format'
import { useUi } from '../ui'
import { t, tk } from '../i18n'

const MSSQL_AUTH_LABEL: Record<MssqlAuth, string> = {
  sql: tk('SQL Server 로그인'),
  integrated: tk('Windows 인증 (지금 로그인한 계정)'),
  windows: tk('Windows 계정 (아이디·비밀번호)'),
  'entra-interactive': tk('Entra ID — 브라우저 로그인 (MFA)'),
  'entra-password': tk('Entra ID — 비밀번호'),
  'entra-sp': tk('Entra ID — 서비스 주체 (앱)'),
  'entra-default': tk('Entra ID — 이 PC의 Azure 로그인'),
}
const MSSQL_AUTH_HINT: Partial<Record<MssqlAuth, string>> = {
  integrated: tk('지금 Windows에 로그인한 계정으로 비밀번호 없이 로그인해요 (Kerberos, 안 되면 NTLM). 회사 도메인에 들어 있는 PC에서 써요.'),
  windows: tk('다른 도메인 계정의 아이디·비밀번호로 로그인해요 (NTLM).'),
  'entra-interactive': tk('연결할 때 기본 브라우저에서 Microsoft 로그인을 해요 (MFA 포함). 로그인을 기억하면 앱을 다시 켜도 묻지 않아요.'),
  'entra-password': tk('MFA가 켜진 계정은 안 돼요. 그럴 때는 브라우저 로그인을 고르세요.'),
  'entra-sp': tk('Entra ID에 등록한 앱의 ID와 클라이언트 비밀로 로그인해요.'),
  'entra-default': tk('Azure CLI(az login)·Azure PowerShell·환경 변수·관리 ID 가운데 이 PC에 있는 로그인을 차례로 찾아 써요.'),
}

const COLORS = ['', '#3d6fd8', '#1f9d55', '#e48e00', '#d9443f', '#8a5cf6', '#0e9fd8', '#64748b']
const KEEP_ALIVE = [0, 30, 60, 120, 300, 600]
const INIT_EXAMPLE: Record<DriverKind, string> = {
  sqlite: 'PRAGMA foreign_keys = ON;',
  mysql: "SET time_zone = '+09:00';",
  mariadb: "SET time_zone = '+09:00';",
  postgres: "SET TIME ZONE 'Asia/Seoul';",
  mssql: 'SET LOCK_TIMEOUT 10000;',
  oracle: "ALTER SESSION SET TIME_ZONE = 'Asia/Seoul';",
  clickhouse: 'SET max_threads = 4;',
  duckdb: 'SET threads = 4;',
  files: 'SET threads = 4;',
  redis: 'CLIENT SETNAME dboard',
  mongodb: 'db.runCommand({ ping: 1 })',
  firebird: "SET TIME ZONE 'Asia/Seoul';",
}

/** 경로 칸 + 찾아보기 */
function PathInput({ value, onChange, onPick }: { value: string; onChange: (v: string) => void; onPick: () => void }) {
  return (
    <div className="row-input">
      <input value={value} onChange={(e) => onChange(e.target.value)} className="mono" />
      <button type="button" className="btn" onClick={onPick}><FolderOpen />{t('찾아보기')}</button>
    </div>
  )
}

/** SSH 서버 하나의 칸들 (경유 서버·마지막 SSH 서버 같은 모양) */
function HopFields({ hop, onChange, password, passphrase, savedPassword, savedPassphrase, onSecret }: {
  hop: SshHop
  onChange: (patch: Partial<SshHop>) => void
  password: string | undefined
  passphrase: string | undefined
  savedPassword: boolean
  savedPassphrase: boolean
  onSecret: (k: 'password' | 'passphrase', v: string) => void
}) {
  const ph = (has: boolean) => (has ? t('저장된 비밀번호 그대로') : '')
  const pickKey = async () => {
    const f = await api.pickKeyFile()
    if (f) onChange({ keyFile: f })
  }
  return (
    <>
      <div className="two fit">
        <Field label={t('SSH 호스트')}>
          <input value={hop.host} onChange={(e) => onChange({ host: e.target.value })} />
        </Field>
        <Field label={t('포트')}>
          <input type="number" value={hop.port || ''} onChange={(e) => onChange({ port: Number(e.target.value) || 22 })} style={{ width: 110 }} />
        </Field>
      </div>
      <div className="two">
        <Field label={t('SSH 사용자')}>
          <input value={hop.user} onChange={(e) => onChange({ user: e.target.value })} autoComplete="off" />
        </Field>
        <Field label={t('인증 방식')}>
          <select value={hop.auth} onChange={(e) => onChange({ auth: e.target.value as SshHop['auth'] })}>
            <option value="password">{t('비밀번호')}</option>
            <option value="key">{t('개인 키 파일')}</option>
            <option value="agent">{t('SSH 에이전트 (OpenSSH agent·Pageant)')}</option>
          </select>
        </Field>
      </div>
      {hop.auth === 'agent' ? (
        <p className="muted small">{t('이 PC에서 돌고 있는 SSH 에이전트에 든 키로 로그인해요 (Windows OpenSSH 에이전트 서비스, 없으면 Pageant). 비밀번호를 저장하지 않아요.')}</p>
      ) : hop.auth === 'password' ? (
        <Field label={t('SSH 비밀번호')}>
          <input type="password" value={password ?? ''} placeholder={ph(savedPassword)} onChange={(e) => onSecret('password', e.target.value)} autoComplete="new-password" />
        </Field>
      ) : (
        <>
          <Field label={t('개인 키 파일')}>
            <PathInput value={hop.keyFile} onChange={(v) => onChange({ keyFile: v })} onPick={pickKey} />
          </Field>
          <Field label={t('키 암호 (걸려 있으면)')}>
            <input type="password" value={passphrase ?? ''} placeholder={ph(savedPassphrase)} onChange={(e) => onSecret('passphrase', e.target.value)} autoComplete="new-password" />
          </Field>
        </>
      )}
    </>
  )
}

export function ConnectionDialog({ initial, driver, onClose, onSaved }: { initial?: ConnectionInfo; driver?: DriverKind; onClose: () => void; onSaved: (c: ConnectionInfo) => void }) {
  const ui = useUi()
  const [c, setC] = useState<ConnectionConfig>(() => {
    if (!initial) return newConnection(driver ?? 'postgres')
    const { saved: _saved, ...config } = initial
    void _saved
    return config
  })
  const [secrets, setSecrets] = useState<SecretsInput>({})
  const [tab, setTab] = useState<'general' | 'ssh' | 'advanced'>('general')
  const [test, setTest] = useState<{ state: 'idle' | 'busy' | 'ok' | 'fail'; text: string }>({ state: 'idle', text: '' })
  const saved: ConnectionInfo['saved'] = initial?.saved ?? {}
  const set = (patch: Partial<ConnectionConfig>) => setC((x) => ({ ...x, ...patch }))
  const setSsh = (patch: Partial<ConnectionConfig['ssh']>) => setC((x) => ({ ...x, ssh: { ...x.ssh, ...patch } }))
  const jumps = c.ssh.jumps ?? []
  const setJumps = (next: SshJump[]) => setSsh({ jumps: next })
  const setJump = (i: number, patch: Partial<SshJump>) => setJumps(jumps.map((j, k) => (k === i ? { ...j, ...patch } : j)))
  const addJump = () => setJumps([...jumps, { id: crypto.randomUUID(), host: '', port: 22, user: c.ssh.user, auth: 'password', keyFile: '' }])
  const removeJump = (i: number) => setJumps(jumps.filter((_, k) => k !== i))
  const moveJump = (i: number, d: number) => {
    const next = [...jumps]
    const [x] = next.splice(i, 1)
    next.splice(i + d, 0, x)
    setJumps(next)
  }
  const proxy: ProxyConfig = c.proxy ?? { type: 'none', host: '', port: 1080, user: '' }
  const setProxy = (patch: Partial<ProxyConfig>) => set({ proxy: { ...proxy, ...patch } })
  const sslFiles: SslFiles = c.sslFiles ?? { ca: '', cert: '', key: '', wallet: '' }
  const setSslFiles = (patch: Partial<SslFiles>) => set({ sslFiles: { ...sslFiles, ...patch } })
  const pickCert = async (kind: 'file' | 'folder', field: keyof SslFiles) => {
    const f = await api.pickCertFile(kind)
    if (f) setSslFiles({ [field]: f })
  }
  // ~/.ssh/config의 Host 별칭 → SSH 서버 + ProxyJump 경유 서버
  const importSshConfig = async (e: ReactMouseEvent) => {
    const hosts = await api.sshConfigHosts().catch(() => [])
    if (!hosts.length) {
      ui.notify(t('~/.ssh/config에 Host 별칭이 없어요'), 'info')
      return
    }
    ui.menu(e, hosts.map((h) => ({
      label: `${h.alias}  ·  ${h.user}@${h.host}${h.port !== 22 ? ':' + h.port : ''}${h.jumps.length ? '  ' + t('(경유 {n})', { n: h.jumps.length }) : ''}`,
      onClick: () => {
        const { alias: _a, jumps: js, proxyCommand, ...last } = h
        void _a
        setSsh({ enabled: true, ...last, jumps: js.map((j) => ({ ...j, id: crypto.randomUUID() })) })
        ui.notify(proxyCommand ? t('{alias}을(를) 가져왔어요. ProxyCommand는 따라 할 수 없어서 뺐어요.', { alias: h.alias }) : t('{alias}을(를) 가져왔어요', { alias: h.alias }), proxyCommand ? 'info' : 'success')
      },
    })))
  }
  const hopName = (h: { host: string; port: number }) => (h.host ? `${h.host}${h.port && h.port !== 22 ? ':' + h.port : ''}` : '?')
  const chain = [t('이 PC'), ...(proxy.type !== 'none' ? [t('프록시 {host}', { host: proxy.host || '?' })] : []), ...jumps.map(hopName), hopName(c.ssh), `DB ${c.host || 'localhost'}:${c.port || ''}`].join('  →  ')
  const isFile = isFileDriver(c.driver)
  // DuckDB 엔진은 처음 쓸 때 받는다 → 접속 창에 있는지 보여 준다
  const engine = useQuery({ queryKey: ['engine-status'], queryFn: () => api.engineStatus(), enabled: usesDuckdb(c.driver) })

  const pickDriver = (d: DriverKind) => {
    if (d === c.driver) return
    // 다른 종류의 연결 시험 결과는 지운다
    setTest({ state: 'idle', text: '' })
    const fresh = newConnection(d)
    // 바꾸기 전 기본 포트·사용자였으면 새 종류의 기본값으로
    setC((x) => ({
      ...x,
      driver: d,
      port: x.port === DEFAULT_PORTS[x.driver] || !x.port ? fresh.port : x.port,
      user: x.user === newConnection(x.driver).user ? fresh.user : x.user,
      host: isFileDriver(d) ? x.host : x.host || 'localhost',
      ssl: x.ssl === newConnection(x.driver).ssl ? fresh.ssl : x.ssl,
    }))
    if (isFileDriver(d) && tab === 'ssh') setTab('general')
  }

  const autoName = () => {
    if (c.name.trim()) return c.name.trim()
    if (isFile) return c.file.split(/[\\/]/).pop() || DRIVER_LABEL[c.driver]
    return `${c.host || 'localhost'}${c.database ? '/' + c.database : ''}`
  }

  const runTest = async () => {
    if (usesDuckdb(c.driver) && !(await ensureDuckdbEngine(ui))) return
    void engine.refetch()
    setTest({ state: 'busy', text: '' })
    try {
      const r = await api.testConnection({ ...c, name: autoName() }, secrets)
      setTest({ state: 'ok', text: t('{version} · {ms}ms', { version: r.version, ms: r.ms }) })
    } catch (e) {
      setTest({ state: 'fail', text: errorText(e) })
    }
  }

  const save = async () => {
    try {
      const info = await api.saveConnection({ ...c, name: autoName() }, secrets)
      ui.notify(t('접속 정보를 저장했어요: {name}', { name: info.name }), 'success')
      onSaved(info)
    } catch (e) {
      ui.notify(errorText(e), 'error')
    }
  }

  const pickFile = async (mode: 'open' | 'create' | 'folder') => {
    try {
      const f = await api.pickDbFile(c.driver === 'files' ? 'files' : c.driver === 'duckdb' ? 'duckdb' : 'sqlite', mode)
      if (f) set({ file: f })
    } catch (e) {
      ui.notify(errorText(e), 'error')
    }
  }

  const forgetLogins = async () => {
    await api.forgetEntraLogins()
    ui.notify(t('기억한 Entra ID 로그인을 지웠어요. 다음에 연결할 때 다시 로그인해요.'), 'info')
  }

  const forgetKey = async () => {
    await api.forgetHostKey(c.ssh.host, c.ssh.port)
    ui.notify(t('기억한 SSH 호스트 키를 지웠어요. 다음에 연결할 때 새로 기억해요.'), 'info')
  }

  const pwPlaceholder = (has: boolean) => (has ? t('저장된 비밀번호 그대로') : '')

  // SQL Server 로그인 방식에 따라 보이는 칸
  const auth: MssqlAuth = c.driver === 'mssql' ? (c.mssqlAuth ?? 'sql') : 'sql'
  const entra = c.driver === 'mssql' && isEntraAuth(auth)
  const usesPassword = needsPassword(c)
  const showUser = auth !== 'integrated' && auth !== 'entra-sp' && auth !== 'entra-default'
  const userLabel = auth === 'windows' ? t('Windows 사용자') : auth === 'entra-interactive' ? t('계정 (선택)') : auth === 'entra-password' ? t('사용자 (이메일)') : t('사용자')
  const userPlaceholder = auth === 'windows' ? 'CORP\\kim' : entra ? 'kim@contoso.com' : undefined
  const pickAuth = (a: MssqlAuth) => {
    setTest({ state: 'idle', text: '' })
    // 기본 사용자(sa)는 다른 방식에 맞지 않아 비운다
    setC((x) => ({ ...x, mssqlAuth: a, user: a !== 'sql' && x.user === newConnection('mssql').user ? '' : a === 'sql' && !x.user ? newConnection('mssql').user : x.user }))
  }

  return (
    <Dialog
      title={initial ? t('접속 정보 고치기') : t('새 연결')}
      icon={Plug}
      width={640}
      submitLabel={t('저장')}
      onClose={onClose}
      onSubmit={save}
      className="conn-dialog"
      footer={
        <div className="test-area">
          <button type="button" className="btn" onClick={runTest} disabled={test.state === 'busy'}>
            {test.state === 'busy' ? <LoaderCircle className="spin" /> : <Plug />}{t('연결 시험')}
          </button>
          {test.state === 'ok' && <span className="test-ok"><CircleCheck />{test.text}</span>}
          {test.state === 'fail' && <span className="test-fail" title={test.text}><CircleAlert /><span className="ellipsis">{test.text}</span></span>}
        </div>
      }
    >
      <div className="driver-cards" role="radiogroup" aria-label={t('DB 종류')}>
        {DRIVER_KINDS.map((d) => (
          <button key={d} type="button" role="radio" aria-checked={c.driver === d} className={`driver-card ${c.driver === d ? 'on' : ''}`} onClick={() => pickDriver(d)}>
            <DriverBadge driver={d} size={30} />
            <span>{DRIVER_LABEL[d]}</span>
          </button>
        ))}
      </div>
      <p className="muted small compat">{c.driver === 'clickhouse'
        ? t('ClickHouse는 HTTP 포트(기본 8123, HTTPS는 8443)로 연결해요.')
        : c.driver === 'redis'
          ? t('Valkey 등 Redis 호환 서버도 연결돼요. 편집기에는 redis-cli처럼 한 줄에 명령 하나씩 써요.')
          : c.driver === 'mongodb'
            ? t('서버 하나에 바로 연결해요. 편집기에는 mongosh처럼 db.컬렉션.find({ … })를 써요.')
        : c.driver === 'firebird'
          ? t('Firebird 3.0 이상 서버에 바로 연결해요 (클라이언트 라이브러리 필요 없음). 서버 없이 파일만 여는 embedded는 안 돼요.')
        : c.driver === 'oracle'
          ? t('Oracle 12.1 이상에 바로 연결해요 (Instant Client 필요 없음).')
          : t('TiDB 등 MySQL 호환 DB는 MySQL로, CockroachDB·TimescaleDB 등 PostgreSQL 호환 DB는 PostgreSQL로, Azure SQL은 SQL Server로 연결하세요.')}</p>

      <Tabs value={tab} onChange={setTab} tabs={isFile ? [{ value: 'general', label: t('일반') }, { value: 'advanced', label: t('고급') }] : [{ value: 'general', label: t('일반') }, { value: 'ssh', label: c.ssh.enabled ? (jumps.length ? t('SSH 터널 ({n}단계)', { n: jumps.length + 1 }) : t('SSH 터널 (사용)')) : t('SSH 터널') }, { value: 'advanced', label: proxy.type !== 'none' ? t('고급 (프록시)') : t('고급') }]} />

      {tab === 'general' && (
        <div className="form-grid">
          <Field label={t('이름')}>
            <input value={c.name} placeholder={autoName()} onChange={(e) => set({ name: e.target.value })} data-autofocus />
          </Field>
          <Field label={t('색')}>
            <div className="swatches">
              {COLORS.map((col) => (
                <button key={col || 'none'} type="button" className={`swatch ${c.color === col ? 'on' : ''}`} style={{ background: col || 'transparent' }} title={col ? col : t('색 없음')} onClick={() => set({ color: col })} />
              ))}
            </div>
          </Field>
          {isFile ? (
            <>
              {c.driver === 'files' ? (
                <Field label={t('데이터 폴더 또는 파일')} hint={t('폴더 안의 CSV·TSV·Parquet·JSON·엑셀(xlsx) 파일이 표(뷰)로 보여요. SQL로 조회·조인하고 다른 DB로 옮길 수 있어요. 파일을 더하거나 고치면 탐색기를 새로 고칠 때 다시 읽어요.')}>
                  <div className="row-input">
                    <input value={c.file} onChange={(e) => set({ file: e.target.value })} placeholder={'C:\\data\\exports'} className="mono" />
                    <button type="button" className="btn" onClick={() => pickFile('folder')}><FolderOpen />{t('폴더 고르기')}</button>
                    <button type="button" className="btn" onClick={() => pickFile('open')}><FileSpreadsheet />{t('파일 고르기')}</button>
                  </div>
                </Field>
              ) : (
              <Field label={t('{db} 파일', { db: DRIVER_LABEL[c.driver] })} hint={c.driver === 'duckdb' ? t('없는 파일은 처음 연결할 때 만들어져요.') : t('파일이 없으면 "새 파일"로 만드세요.')}>
                <div className="row-input">
                  <input value={c.file} onChange={(e) => set({ file: e.target.value })} placeholder={c.driver === 'duckdb' ? 'C:\\data\\app.duckdb' : 'C:\\data\\app.db'} className="mono" />
                  <button type="button" className="btn" onClick={() => pickFile('open')}><FolderOpen />{t('찾아보기')}</button>
                  <button type="button" className="btn" onClick={() => pickFile('create')}><FilePlus2 />{t('새 파일')}</button>
                </div>
              </Field>
              )}
              {usesDuckdb(c.driver) && engine.data && (
                <div className="engine-note small">
                  {engine.data.installed
                    ? <span className="with-icon muted"><CircleCheck className="ok-icon" />{t('DuckDB 엔진 {version} 준비됨', { version: engine.data.version })}</span>
                    : <>
                        <span className="muted">{t('DuckDB 엔진(약 {size}MB)을 처음 한 번 받아야 해요.', { size: (engine.data.size / 1_000_000).toFixed(0) })}</span>
                        <button type="button" className="btn" onClick={() => ui.open((close) => <EngineDialog onDone={() => { close(); void engine.refetch() }} />)}><HardDriveDownload />{t('엔진 받기…')}</button>
                      </>}
                </div>
              )}
            </>
          ) : (
            <>
              <div className="two fit">
                <Field label={t('호스트')}>
                  <input value={c.host} onChange={(e) => set({ host: e.target.value })} placeholder="localhost" />
                </Field>
                <Field label={t('포트')}>
                  <input type="number" value={c.port || ''} onChange={(e) => set({ port: Number(e.target.value) || 0 })} style={{ width: 110 }} />
                </Field>
              </div>
              <Field label={c.driver === 'oracle' ? t('서비스 이름') : c.driver === 'redis' ? t('DB 번호') : c.driver === 'firebird' ? t('DB 파일 (서버 경로 또는 별칭)') : t('DB')} hint={c.driver === 'redis' ? t('비우면 0') : c.driver === 'firebird' ? t('예: /var/lib/firebird/data/shop.fdb 또는 서버에 등록한 별칭') : c.driver === 'mongodb' ? t('비우면 test (로그인은 admin DB 기준)') : c.driver === 'postgres' ? t('비우면 postgres') : c.driver === 'mssql' ? t('비우면 master') : c.driver === 'oracle' ? t('예: ORCLPDB1, XEPDB1, FREEPDB1') : c.driver === 'clickhouse' ? t('비우면 default') : t('비워도 돼요 (탐색기에서 고름)')}>
                <input value={c.database} onChange={(e) => set({ database: e.target.value })} />
              </Field>
              {c.driver === 'mssql' && (
                <Field label={t('인증')} hint={MSSQL_AUTH_HINT[auth] ? t(MSSQL_AUTH_HINT[auth]!) : undefined}>
                  <select value={auth} onChange={(e) => pickAuth(e.target.value as MssqlAuth)}>
                    {MSSQL_AUTHS.map((a) => <option key={a} value={a}>{t(MSSQL_AUTH_LABEL[a])}</option>)}
                  </select>
                </Field>
              )}
              {(showUser || usesPassword) && (
                <div className={showUser && usesPassword ? 'two' : ''}>
                  {showUser && (
                    <Field label={userLabel}>
                      <input value={c.user} onChange={(e) => set({ user: e.target.value })} placeholder={userPlaceholder} autoComplete="off" />
                    </Field>
                  )}
                  {usesPassword && (
                    <Field label={auth === 'entra-sp' ? t('클라이언트 비밀') : t('비밀번호')}>
                      <input type="password" value={secrets.password ?? ''} placeholder={pwPlaceholder(!!saved.password)} onChange={(e) => setSecrets({ ...secrets, password: e.target.value })} autoComplete="new-password" />
                    </Field>
                  )}
                </div>
              )}
              {entra && (
                <div className="two">
                  <Field label={auth === 'entra-sp' ? t('테넌트 ID') : t('테넌트 (선택)')} hint={auth === 'entra-sp' ? undefined : t('비우면 회사·학교 계정 아무거나')}>
                    <input value={c.entra?.tenant ?? ''} onChange={(e) => set({ entra: { tenant: e.target.value, clientId: c.entra?.clientId ?? '' } })} placeholder="contoso.onmicrosoft.com" className="mono" autoComplete="off" />
                  </Field>
                  <Field label={auth === 'entra-sp' ? t('앱(클라이언트) ID') : auth === 'entra-default' ? t('관리 ID의 클라이언트 ID (선택)') : t('앱(클라이언트) ID (선택)')} hint={auth === 'entra-sp' || auth === 'entra-default' ? undefined : t('비우면 기본 공개 앱')}>
                    <input value={c.entra?.clientId ?? ''} onChange={(e) => set({ entra: { tenant: c.entra?.tenant ?? '', clientId: e.target.value } })} placeholder="00000000-0000-0000-0000-000000000000" className="mono" autoComplete="off" />
                  </Field>
                </div>
              )}
              {usesPassword && (
                <Check checked={c.savePassword} onChange={(v) => set({ savePassword: v })}>
                  <span className="with-icon"><ShieldCheck className="small-icon" />{t('비밀번호 저장 (Windows 계정 암호화로 저장, 끄면 연결할 때마다 물어봄)')}</span>
                </Check>
              )}
              {auth === 'entra-interactive' && (
                <div className="row-input">
                  <Check checked={c.savePassword} onChange={(v) => set({ savePassword: v })}>
                    <span className="with-icon"><ShieldCheck className="small-icon" />{t('로그인 기억 (Windows 계정 암호화로 저장, 끄면 앱을 다시 켤 때마다 로그인)')}</span>
                  </Check>
                  <button type="button" className="btn" onClick={forgetLogins}>{t('기억한 로그인 지우기')}</button>
                </div>
              )}
              <Field label={c.driver === 'mssql' ? t('암호화') : c.driver === 'clickhouse' ? t('HTTPS') : t('SSL')} hint={entra && c.ssl === 'off' ? t('Entra ID 로그인은 늘 암호화해서 연결해요') : undefined}>
                <select value={c.ssl} onChange={(e) => set({ ssl: e.target.value as SslMode })}>
                  <option value="off">{t('끔')}</option>
                  <option value="require">{t('켬 (인증서 확인 안 함)')}</option>
                  <option value="verify">{t('켬 + 인증서 확인')}</option>
                </select>
              </Field>
            </>
          )}
          <Check checked={c.showSystem} onChange={(v) => set({ showSystem: v })}>{t('시스템 DB·스키마도 보기')}</Check>
          <div className="checks safety">
            <Check checked={c.production === true} onChange={(v) => set({ production: v })}>
              <b>{t('운영 DB')}</b> <span className="muted">— {t('편집기가 수동 커밋으로 시작하고, 데이터를 바꾸는 문장은 실행 전에 한 번 더 물어요. 탭에 빨간 줄')}</span>
            </Check>
            <Check checked={c.readOnly === true} onChange={(v) => set({ readOnly: v })}>
              <b>{t('읽기 전용')}</b> <span className="muted">— {t('데이터·구조를 바꾸는 문장, 표 고치기, 가져오기를 막아요')}</span>
            </Check>
          </div>
        </div>
      )}

      {tab === 'ssh' && !isFile && (
        <div className="form-grid">
          <Check checked={c.ssh.enabled} onChange={(v) => setSsh({ enabled: v })}>{t('SSH 터널로 연결 (DB 서버 앞의 SSH 서버를 거쳐 감)')}</Check>
          <fieldset disabled={!c.ssh.enabled} className="plain">
            <div className="chain-row">
              <p className="chain small mono" aria-label={t('연결 경로')}>{chain}</p>
              <button type="button" className="btn" onClick={(e) => void importSshConfig(e)}><FileInput />{t('SSH 설정에서 가져오기')}</button>
            </div>
            {jumps.map((j, i) => (
              <div key={j.id} className="hop-box" aria-label={t('경유 서버 {n}', { n: i + 1 })}>
                <div className="hop-head">
                  <b>{t('경유 서버 {n}', { n: i + 1 })}</b>
                  <span className="grow" />
                  <button type="button" className="tbtn" title={t('위로')} aria-label={t('위로')} disabled={i === 0} onClick={() => moveJump(i, -1)}><ArrowUp /></button>
                  <button type="button" className="tbtn" title={t('아래로')} aria-label={t('아래로')} disabled={i === jumps.length - 1} onClick={() => moveJump(i, 1)}><ArrowDown /></button>
                  <button type="button" className="tbtn" title={t('빼기')} aria-label={t('경유 서버 {n} 빼기', { n: i + 1 })} onClick={() => removeJump(i)}><Trash2 /></button>
                </div>
                <HopFields
                  hop={j}
                  onChange={(patch) => setJump(i, patch)}
                  password={secrets[`jumpPassword:${j.id}`]}
                  passphrase={secrets[`jumpPassphrase:${j.id}`]}
                  savedPassword={!!saved[`jumpPassword:${j.id}`]}
                  savedPassphrase={!!saved[`jumpPassphrase:${j.id}`]}
                  onSecret={(k, v) => setSecrets({ ...secrets, [k === 'password' ? `jumpPassword:${j.id}` : `jumpPassphrase:${j.id}`]: v })}
                />
              </div>
            ))}
            {jumps.length < MAX_SSH_JUMPS && (
              <button type="button" className="btn add-hop" onClick={addJump}><Plus />{t('경유 서버 추가')}</button>
            )}
            <div className="hop-box main">
              <div className="hop-head"><b>{jumps.length ? t('SSH 서버 (마지막 — DB에 닿는 서버)') : t('SSH 서버')}</b></div>
              <HopFields
                hop={c.ssh}
                onChange={setSsh}
                password={secrets.sshPassword}
                passphrase={secrets.sshPassphrase}
                savedPassword={!!saved.sshPassword}
                savedPassphrase={!!saved.sshPassphrase}
                onSecret={(k, v) => setSecrets({ ...secrets, [k === 'password' ? 'sshPassword' : 'sshPassphrase']: v })}
              />
            </div>
            <p className="muted small">{t('경유 서버는 이 PC에서 가까운 것부터 차례로 거쳐요 (ssh -J와 같음). 각 서버의 주소는 앞 서버에서 본 주소로, DB 호스트·포트는 마지막 SSH 서버에서 본 주소로 적으세요 (보통 localhost). 서버마다 처음 연결할 때 호스트 키를 기억하고, 바뀌면 연결하지 않아요.')}</p>
            {c.ssh.host && <button type="button" className="link" onClick={forgetKey}>{t('기억한 호스트 키 지우기')}</button>}
          </fieldset>
        </div>
      )}

      {tab === 'advanced' && (
        <div className="form-grid">
          {!isFile && (
            <>
              <div className="section-title">{t('프록시')}</div>
              <Field label={t('종류')}>
                <select value={proxy.type} onChange={(e) => setProxy({ type: e.target.value as ProxyConfig['type'], port: proxy.port || (e.target.value === 'http' ? 8080 : 1080) })}>
                  <option value="none">{t('쓰지 않음')}</option>
                  <option value="socks5">SOCKS5</option>
                  <option value="http">{t('HTTP (CONNECT)')}</option>
                </select>
              </Field>
              {proxy.type !== 'none' && (
                <>
                  <div className="two fit">
                    <Field label={t('프록시 호스트')}>
                      <input value={proxy.host} onChange={(e) => setProxy({ host: e.target.value })} />
                    </Field>
                    <Field label={t('포트')}>
                      <input type="number" value={proxy.port || ''} onChange={(e) => setProxy({ port: Number(e.target.value) || 0 })} style={{ width: 110 }} />
                    </Field>
                  </div>
                  <div className="two">
                    <Field label={t('프록시 사용자')} hint={t('비우면 인증 없음')}>
                      <input value={proxy.user} onChange={(e) => setProxy({ user: e.target.value })} autoComplete="off" />
                    </Field>
                    <Field label={t('프록시 비밀번호')}>
                      <input type="password" value={secrets.proxyPassword ?? ''} placeholder={pwPlaceholder(!!saved.proxyPassword)} disabled={!proxy.user} onChange={(e) => setSecrets({ ...secrets, proxyPassword: e.target.value })} autoComplete="new-password" />
                    </Field>
                  </div>
                  <p className="muted small">{c.ssh.enabled ? t('첫 SSH 서버까지 프록시를 거쳐요.') : t('DB 서버까지 프록시를 거쳐요.')}</p>
                </>
              )}

              <div className="section-title">{t('SSL 인증서 파일')}</div>
              {c.ssl === 'off' && <p className="muted small">{t('일반 탭에서 SSL을 켜면 쓸 수 있어요.')}</p>}
              <fieldset disabled={c.ssl === 'off'} className="plain">
                {c.driver === 'oracle' ? (
                  <Field label={t('지갑 폴더 (ewallet.pem)')} hint={t('CA·클라이언트 인증서가 든 Oracle 지갑. 비우면 시스템 인증서로 확인해요.')}>
                    <PathInput value={sslFiles.wallet} onChange={(v) => setSslFiles({ wallet: v })} onPick={() => pickCert('folder', 'wallet')} />
                  </Field>
                ) : (
                  <>
                    <Field label={t('CA 인증서')} hint={t('서버 인증서를 확인할 CA (비우면 시스템 인증서). "켬 + 인증서 확인"일 때 써요.')}>
                      <PathInput value={sslFiles.ca} onChange={(v) => setSslFiles({ ca: v })} onPick={() => pickCert('file', 'ca')} />
                    </Field>
                    <Field label={t('클라이언트 인증서')} hint={t('서버가 인증서 로그인을 요구할 때만')}>
                      <PathInput value={sslFiles.cert} onChange={(v) => setSslFiles({ cert: v })} onPick={() => pickCert('file', 'cert')} />
                    </Field>
                    <Field label={t('클라이언트 개인 키')}>
                      <PathInput value={sslFiles.key} onChange={(v) => setSslFiles({ key: v })} onPick={() => pickCert('file', 'key')} />
                    </Field>
                  </>
                )}
                <Field label={c.driver === 'oracle' ? t('지갑 암호 (걸려 있으면)') : t('키 암호 (걸려 있으면)')}>
                  <input type="password" value={secrets.sslPassphrase ?? ''} placeholder={pwPlaceholder(!!saved.sslPassphrase)} disabled={c.driver === 'oracle' ? !sslFiles.wallet : !sslFiles.key} onChange={(e) => setSecrets({ ...secrets, sslPassphrase: e.target.value })} autoComplete="new-password" />
                </Field>
              </fieldset>
            </>
          )}

          <div className="section-title">{t('연결')}</div>
          <Field label={c.driver === 'redis' || c.driver === 'mongodb' ? t('연결 후 실행할 명령') : t('연결 후 실행할 SQL')} hint={t('연결을 열 때마다 먼저 실행해요 (SET 문 등, 여러 문장 가능). 실패하면 연결하지 않아요.')}>
            <textarea className="mono init-sql" rows={3} value={c.initSql ?? ''} onChange={(e) => set({ initSql: e.target.value })} spellCheck={false} placeholder={INIT_EXAMPLE[c.driver]} />
          </Field>
          {!isFile && (
            <Field label={t('연결 유지')} hint={t('쉬는 연결에 이 간격마다 가벼운 쿼리를 보내 방화벽·서버가 끊지 않게 해요. 끊긴 연결은 다음에 쓸 때 저절로 다시 연결해요.')}>
              <select value={c.keepAlive ?? 0} onChange={(e) => set({ keepAlive: Number(e.target.value) })}>
                {KEEP_ALIVE.map((sec) => <option key={sec} value={sec}>{sec === 0 ? t('안 함') : sec < 60 ? t('{n}초마다', { n: sec }) : t('{n}분마다', { n: sec / 60 })}</option>)}
              </select>
            </Field>
          )}
        </div>
      )}
    </Dialog>
  )
}
