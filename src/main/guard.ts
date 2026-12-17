// 화면에서 넘어온 값 검사. 화면(renderer)이 잘못되거나 뚫려도 메인 프로세스가 엉뚱한 파일·값을 다루지 않게.
// 이름(DB·표·열)은 SQL에 넣을 때 따옴표로 감싸므로 여기서는 모양(글자 수, NUL)만 본다.
import path from 'node:path'
import { t } from '../shared/i18n'
import { GEN_KINDS, type ColumnGen, type FakeSpec } from '../shared/fakedata'
import type { TaskSchedule } from '../shared/schedule'
import {
  CSV_DELIMITERS, DRIVER_KINDS, EXPORT_FORMATS, type Cell, type ConnectionConfig, type CsvReadOptions, type CsvWriteOptions, type DataQuery, type ImportOptions,
  type DumpObject, type DumpOptions, type RowChange, type SavedTask, type SecretsInput, TASK_KINDS, type SortKey, type TableRef, type UserAction, isFileDriver, isSecretName, MAX_SSH_JUMPS, MSSQL_AUTHS } from '../shared/types'

export function checkDumpOptions(v: unknown): DumpOptions {
  const o = checkObject(v)
  const r = { structure: checkBool(o.structure), data: checkBool(o.data), drop: checkBool(o.drop), batch: checkInt(o.batch, 1, 10_000) }
  if (!r.structure && !r.data) throw new Error(t('구조와 데이터 중 하나는 골라 주세요'))
  return r
}

export function checkDumpObjects(v: unknown): DumpObject[] {
  if (!Array.isArray(v) || v.length > 20_000) throw new Error(t('잘못된 요청'))
  return v.map((x) => {
    const o = checkObject(x)
    const name = checkName(o.name)
    if (!name) throw new Error(t('잘못된 요청'))
    return { name, kind: checkOneOf(o.kind, ['table', 'view'] as const) }
  })
}

/** 이번 실행에서 사용자가 파일 고르기 창으로 고른 파일 (CSV 가져오기) */
const picked = new Set<string>()

export function allowFile(file: string) {
  picked.add(path.resolve(file))
}

export function checkPickedFile(file: unknown): string {
  if (typeof file !== 'string' || !picked.has(path.resolve(file))) throw new Error(t('파일 고르기로 고른 파일만 쓸 수 있어요'))
  return path.resolve(file)
}

export function checkText(v: unknown, max = 100_000): string {
  if (typeof v !== 'string' || v.length > max || v.includes('\0')) throw new Error(t('잘못된 요청'))
  return v
}

export function checkBool(v: unknown): boolean {
  if (typeof v !== 'boolean') throw new Error(t('잘못된 요청'))
  return v
}

export function checkInt(v: unknown, min = 0, max = 1_000_000_000): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new Error(t('잘못된 요청'))
  return v
}

export function checkOneOf<T extends string>(v: unknown, allowed: readonly T[]): T {
  if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) throw new Error(t('잘못된 요청'))
  return v as T
}

export function checkObject(v: unknown): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error(t('잘못된 요청'))
  return v as Record<string, unknown>
}

/** DB·스키마·표·열 이름 ('' 허용) */
export function checkName(v: unknown): string {
  return checkText(v, 512)
}

/** SQL 글 (최대 10MB) */
export function checkSql(v: unknown): string {
  const s = checkText(v, 10_000_000)
  if (!s.trim()) throw new Error(t('실행할 SQL이 없어요'))
  return s
}

/** 편집기 탭 이름 (화면이 만든 무작위 글자) */
export function checkTabKey(v: unknown): string {
  if (typeof v !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(v)) throw new Error(t('잘못된 요청'))
  return v
}

export function checkId(v: unknown): string {
  if (typeof v !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(v)) throw new Error(t('잘못된 요청'))
  return v
}

export function checkRef(v: unknown): TableRef {
  const o = checkObject(v)
  const table = checkName(o.table)
  if (!table) throw new Error(t('잘못된 요청'))
  return { db: checkName(o.db ?? ''), schema: checkName(o.schema ?? ''), table }
}

export function checkCell(v: unknown): Cell {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return typeof v === 'string' ? checkText(v, 50_000_000) : v
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'object' && !Array.isArray(v)) {
    const o = v as Record<string, unknown>
    if (typeof o.bin === 'string' && /^[0-9a-f]*$/i.test(o.bin) && typeof o.size === 'number') return { bin: o.bin, size: o.size }
  }
  throw new Error(t('잘못된 값'))
}

function checkCells(v: unknown, max = 100_000): Cell[] {
  if (!Array.isArray(v) || v.length > max) throw new Error(t('잘못된 값'))
  return v.map(checkCell)
}

function checkValues(v: unknown): Record<string, Cell> {
  const o = checkObject(v)
  const out: Record<string, Cell> = {}
  for (const [k, x] of Object.entries(o)) out[checkName(k)] = checkCell(x)
  return out
}

export function checkChanges(v: unknown): RowChange[] {
  if (!Array.isArray(v) || v.length > 100_000) throw new Error(t('잘못된 요청'))
  return v.map((c): RowChange => {
    const o = checkObject(c)
    const op = checkOneOf(o.op, ['insert', 'update', 'delete'] as const)
    if (op === 'insert') return { op, values: checkValues(o.values) }
    if (op === 'update') return { op, key: checkCells(o.key, 1000), values: checkValues(o.values) }
    return { op, key: checkCells(o.key, 1000) }
  })
}

export function checkSort(v: unknown): SortKey[] {
  if (!Array.isArray(v) || v.length > 20) throw new Error(t('잘못된 요청'))
  return v.map((x) => {
    const o = checkObject(x)
    return { column: checkName(o.column), desc: o.desc === true }
  })
}

export function checkDataQuery(v: unknown): DataQuery {
  const o = checkObject(v)
  return { filter: checkText(o.filter ?? '', 100_000), order: checkSort(o.order ?? []), offset: checkInt(o.offset, 0), limit: checkInt(o.limit, 1, 100_000) }
}

export function checkCsvWrite(v: unknown): CsvWriteOptions {
  const o = checkObject(v)
  return {
    format: checkOneOf(o.format ?? 'csv', EXPORT_FORMATS),
    table: checkText(o.table ?? '', 512),
    dialect: checkOneOf(o.dialect ?? 'sqlite', ['sqlite', 'mysql', 'postgres', 'mssql', 'oracle', 'clickhouse', 'duckdb', 'firebird'] as const),
    delimiter: checkOneOf(o.delimiter ?? ',', CSV_DELIMITERS),
    header: o.header !== false,
    bom: o.bom !== false,
    nullText: checkText(o.nullText ?? '', 20),
  }
}

export function checkCsvRead(v: unknown): CsvReadOptions {
  const o = checkObject(v)
  return {
    delimiter: checkOneOf(o.delimiter, ['auto', ...CSV_DELIMITERS] as const),
    header: o.header !== false,
    encoding: checkOneOf(o.encoding, ['auto', 'utf8', 'euc-kr'] as const),
    sheet: typeof o.sheet === 'number' && Number.isInteger(o.sheet) && o.sheet >= 0 && o.sheet < 1000 ? o.sheet : 0,
  }
}

export function checkImport(v: unknown): ImportOptions {
  const o = checkObject(v)
  if (!Array.isArray(o.mapping) || o.mapping.length > 5000) throw new Error(t('잘못된 요청'))
  return { ...checkCsvRead(o), mapping: o.mapping.map((m) => (m === null ? null : checkName(m) || null)), emptyAsNull: o.emptyAsNull !== false }
}

export function checkFakeSpec(v: unknown): FakeSpec {
  const o = checkObject(v)
  if (!Array.isArray(o.columns) || o.columns.length === 0 || o.columns.length > 2000) throw new Error(t('잘못된 요청'))
  return {
    rows: checkInt(o.rows, 1, 1_000_000),
    seed: checkInt(o.seed ?? 1, 0, 2 ** 31 - 1),
    locale: checkOneOf(o.locale ?? 'ko', ['ko', 'en'] as const),
    columns: o.columns.map((x): ColumnGen => {
      const c = checkObject(x)
      return {
        column: checkName(c.column),
        kind: checkOneOf(c.kind, GEN_KINDS),
        min: checkText(c.min ?? '', 100),
        max: checkText(c.max ?? '', 100),
        scale: checkInt(c.scale ?? 0, 0, 10),
        text: checkText(c.text ?? '', 10_000),
        nullPct: checkInt(c.nullPct ?? 0, 0, 100),
        unique: c.unique === true,
        maxLen: checkInt(c.maxLen ?? 0, 0, 1_000_000),
      }
    }),
  }
}

/** 작업이 쓸 파일: 전체 경로, 확장자는 형식에 맞게 */
function checkTaskFile(v: unknown, exts: string[]): string {
  const f = checkText(v, 4096).trim()
  if (!f || !path.isAbsolute(f) || !exts.includes(path.extname(f).slice(1).toLowerCase())) throw new Error(t('저장할 파일을 다시 골라 주세요'))
  return f
}

export function checkTask(v: unknown): SavedTask {
  const o = checkObject(v)
  const kind = checkOneOf(o.kind, TASK_KINDS)
  const sc = o.schedule === undefined ? null : checkObject(o.schedule)
  const schedule: TaskSchedule | undefined = sc ? {
    kind: checkOneOf(sc.kind ?? 'off', ['off', 'daily', 'weekly', 'interval'] as const),
    time: /^\d{1,2}:\d{2}$/.test(String(sc.time ?? '')) ? String(sc.time) : '09:00',
    days: Array.isArray(sc.days) ? [...new Set(sc.days.map((d) => checkInt(d, 0, 6)))] : [],
    minutes: checkInt(sc.minutes ?? 60, 5, 1440),
    catchUp: sc.catchUp !== false,
  } : undefined
  const base: SavedTask = { id: o.id ? checkId(o.id) : '', name: checkText(o.name ?? '', 200).trim() || kind, kind, ...(schedule ? { schedule } : {}) }
  const names = (x: unknown, max = 5000) => {
    if (!Array.isArray(x) || x.length > max) throw new Error(t('잘못된 요청'))
    return x.map(checkName)
  }
  if (kind === 'export') {
    const e = checkObject(o.export)
    const options = checkCsvWrite(e.options)
    return { ...base, export: { connId: checkId(e.connId), ref: checkRef(e.ref), filter: checkText(e.filter ?? '', 100_000), order: checkSort(e.order ?? []), options, file: checkTaskFile(e.file, [options.format === 'csv' ? 'csv' : options.format, 'txt', 'csv']) } }
  }
  if (kind === 'dump') {
    const e = checkObject(o.dump)
    return { ...base, dump: { connId: checkId(e.connId), db: checkName(e.db ?? ''), schema: checkName(e.schema ?? ''), objects: checkDumpObjects(e.objects), options: checkDumpOptions(e.options), file: checkTaskFile(e.file, ['sql']) } }
  }
  if (kind === 'transfer') {
    const e = checkObject(o.transfer)
    const op = checkObject(e.options)
    return {
      ...base,
      transfer: {
        srcConn: checkId(e.srcConn), srcDb: checkName(e.srcDb ?? ''), srcSchema: checkName(e.srcSchema ?? ''),
        dstConn: checkId(e.dstConn), dstDb: checkName(e.dstDb ?? ''), dstSchema: checkName(e.dstSchema ?? ''),
        tables: names(e.tables),
        options: { create: op.create === true, truncate: op.truncate === true, batch: checkInt(op.batch ?? 500, 1, 5000), stopOnError: op.stopOnError === true },
      },
    }
  }
  const e = checkObject(o.compare)
  const ap = checkObject(e.apply ?? {})
  return { ...base, compare: { srcConn: checkId(e.srcConn), src: checkRef(e.src), dstConn: checkId(e.dstConn), dst: checkRef(e.dst), key: names(e.key ?? [], 100), apply: { insert: ap.insert === true, update: ap.update === true, delete: ap.delete === true } } }
}

export function checkSecrets(v: unknown): SecretsInput {
  const o = v === null || v === undefined ? {} : checkObject(v)
  const out: SecretsInput = {}
  const keys = Object.keys(o)
  if (keys.length > 64) throw new Error(t('잘못된 요청'))
  for (const k of keys) {
    if (!isSecretName(k)) throw new Error(t('잘못된 요청'))
    if (o[k] !== undefined) out[k] = checkText(o[k], 4096)
  }
  return out
}

const COLOR = /^(#[0-9a-f]{6})?$/i

/** 접속 정보: 모양을 맞추고 범위를 넘는 값은 고친다 */
export function checkUserAction(v: unknown): UserAction {
  const o = checkObject(v)
  const kind = checkOneOf(o.kind, ['create', 'drop', 'password', 'grant', 'revoke'] as const)
  const name = checkText(o.name ?? '', 128).trim()
  const host = checkText(o.host ?? '', 255).trim()
  if (kind === 'create') return { kind, name, host, password: checkText(o.password ?? '', 256), login: o.login !== false }
  if (kind === 'drop') return { kind, name, host }
  if (kind === 'password') return { kind, name, host, password: checkText(o.password ?? '', 256) }
  if (!Array.isArray(o.privileges)) throw new Error(t('잘못된 요청'))
  const privileges = o.privileges.map((p) => checkOneOf(p, ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'ALL'] as const))
  return { kind, name, host, privileges, db: checkText(o.db ?? '', 512), schema: checkText(o.schema ?? '', 512), table: checkText(o.table ?? '', 512) }
}

export function checkConfig(v: unknown): ConnectionConfig {
  const o = checkObject(v)
  const ssh = checkObject(o.ssh ?? {})
  const driver = checkOneOf(o.driver, DRIVER_KINDS)
  const name = checkText(o.name ?? '', 200).trim()
  const file = checkText(o.file ?? '', 4096).trim()
  if (isFileDriver(driver) && file && !path.isAbsolute(file)) throw new Error(t('DB 파일은 전체 경로로 적어 주세요'))
  const keyFile = checkText(ssh.keyFile ?? '', 4096).trim()
  const port = (x: unknown, d: number) => (typeof x === 'number' && Number.isInteger(x) && x > 0 && x < 65536 ? x : d)
  const hop = (h: Record<string, unknown>) => ({
    host: checkText(h.host ?? '', 255).trim(),
    port: port(h.port, 22),
    user: checkText(h.user ?? '', 255),
    auth: checkOneOf(h.auth ?? 'password', ['password', 'key', 'agent'] as const),
    keyFile: checkText(h.keyFile ?? '', 4096).trim(),
  })
  if (ssh.jumps !== undefined && (!Array.isArray(ssh.jumps) || ssh.jumps.length > MAX_SSH_JUMPS)) throw new Error(t('경유 서버는 {n}개까지예요', { n: MAX_SSH_JUMPS }))
  const jumps = ((ssh.jumps ?? []) as unknown[]).map((j) => {
    const x = checkObject(j)
    const id = checkText(x.id ?? '', 64)
    if (!/^[\w-]{1,64}$/.test(id)) throw new Error(t('잘못된 요청'))
    return { id, ...hop(x) }
  })
  if (new Set(jumps.map((j) => j.id)).size !== jumps.length) throw new Error(t('잘못된 요청'))
  const proxy = checkObject(o.proxy ?? {})
  const ssl = checkObject(o.sslFiles ?? {})
  const sslFile = (x: unknown) => {
    const f = checkText(x ?? '', 4096).trim()
    if (f && !path.isAbsolute(f)) throw new Error(t('SSL 인증서 파일은 전체 경로로 적어 주세요'))
    return f
  }
  const keepAlive = typeof o.keepAlive === 'number' && Number.isInteger(o.keepAlive) && o.keepAlive >= 0 ? Math.min(o.keepAlive, 3600) : 0
  const color = checkText(o.color ?? '', 7)
  const entra = checkObject(o.entra ?? {})
  // 테넌트·앱 ID는 로그인 주소에 들어가므로 모양을 확인한다
  const tenant = checkText(entra.tenant ?? '', 200).trim()
  const clientId = checkText(entra.clientId ?? '', 64).trim()
  if (tenant && !/^[\w.-]+$/.test(tenant)) throw new Error(t('테넌트는 ID(GUID)나 도메인(예: contoso.onmicrosoft.com)으로 적어 주세요'))
  if (clientId && !/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(clientId)) throw new Error(t('앱(클라이언트) ID는 GUID 모양으로 적어 주세요'))
  return {
    id: o.id ? checkId(o.id) : '',
    name,
    driver,
    color: COLOR.test(color) ? color : '',
    host: checkText(o.host ?? '', 255).trim(),
    port: port(o.port, 0),
    database: checkText(o.database ?? '', 512).trim(),
    user: checkText(o.user ?? '', 512),
    file,
    savePassword: o.savePassword !== false,
    ssl: checkOneOf(o.ssl ?? 'off', ['off', 'require', 'verify'] as const),
    showSystem: o.showSystem === true,
    production: o.production === true,
    readOnly: o.readOnly === true,
    folder: checkText(o.folder ?? '', 100).trim(),
    ssh: {
      enabled: ssh.enabled === true,
      host: checkText(ssh.host ?? '', 255).trim(),
      port: port(ssh.port, 22),
      user: checkText(ssh.user ?? '', 255),
      auth: checkOneOf(ssh.auth ?? 'password', ['password', 'key', 'agent'] as const),
      keyFile,
      jumps,
    },
    proxy: {
      type: checkOneOf(proxy.type ?? 'none', ['none', 'socks5', 'http'] as const),
      host: checkText(proxy.host ?? '', 255).trim(),
      port: port(proxy.port, 1080),
      user: checkText(proxy.user ?? '', 255),
    },
    sslFiles: { ca: sslFile(ssl.ca), cert: sslFile(ssl.cert), key: sslFile(ssl.key), wallet: sslFile(ssl.wallet) },
    initSql: checkText(o.initSql ?? '', 100_000),
    keepAlive,
    mssqlAuth: driver === 'mssql' ? checkOneOf(o.mssqlAuth ?? 'sql', MSSQL_AUTHS) : 'sql',
    entra: { tenant, clientId },
  }
}

/** 연결해도 되는 모양인지 (저장은 덜 채워도 되지만 연결·시험에는 필요) */
export function validateForConnect(c: ConnectionConfig) {
  if (isFileDriver(c.driver)) {
    if (!c.file) throw new Error(t('DB 파일을 골라 주세요'))
    return
  }
  if (!c.host) throw new Error(t('호스트를 적어 주세요'))
  if (!c.port) throw new Error(t('포트를 적어 주세요'))
  if (c.driver === 'oracle' && !c.database.trim()) throw new Error(t('Oracle 서비스 이름을 적어 주세요 (예: ORCLPDB1)'))
  if (c.driver === 'firebird' && !c.database.trim()) throw new Error(t('Firebird DB 파일 경로나 별칭을 적어 주세요 (예: /var/lib/firebird/data/shop.fdb)'))
  if (c.driver === 'mssql') {
    const auth = c.mssqlAuth ?? 'sql'
    if (auth === 'windows' && !/^[^\\]+\\.+$|@/.test(c.user.trim())) throw new Error(t('Windows 계정은 도메인\\사용자(예: CORP\\kim) 또는 kim@corp.com 모양으로 적어 주세요'))
    if (auth === 'integrated' && process.platform !== 'win32') throw new Error(t('Windows 인증은 Windows에서만 쓸 수 있어요'))
    if (auth === 'entra-password' && !c.user.trim()) throw new Error(t('Entra ID 사용자(이메일)를 적어 주세요'))
    if (auth === 'entra-sp' && (!c.entra?.tenant || !c.entra.clientId)) throw new Error(t('서비스 주체는 테넌트와 앱(클라이언트) ID를 적어 주세요'))
  }
  if (c.ssh.enabled) {
    if (!c.ssh.host || !c.ssh.user) throw new Error(t('SSH 호스트와 사용자를 적어 주세요'))
    if (c.ssh.auth === 'key' && !c.ssh.keyFile) throw new Error(t('SSH 개인 키 파일을 골라 주세요'))
    ;(c.ssh.jumps ?? []).forEach((j, i) => {
      if (!j.host || !j.user) throw new Error(t('경유 서버 {n}의 호스트와 사용자를 적어 주세요', { n: i + 1 }))
      if (j.auth === 'key' && !j.keyFile) throw new Error(t('경유 서버 {n}의 개인 키 파일을 골라 주세요', { n: i + 1 }))
    })
  }
  if (c.proxy && c.proxy.type !== 'none' && (!c.proxy.host || !c.proxy.port)) throw new Error(t('프록시 호스트와 포트를 적어 주세요'))
}
